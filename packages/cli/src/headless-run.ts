/**
 * F-29 Headless / SDK 形态 —— `delta run` 非交互入口。
 *
 * 用法：
 *   delta run "任务描述"                     # 人类可读：流式文本到 stdout，过程到 stderr
 *   delta run -p "任务描述" --json           # 结构化输出：单个 JSON 到 stdout
 *   delta run "任务" --output result.txt     # 结果落文件
 *   delta run "任务" -r <sessionId>          # 追加到既有会话
 *
 * 退出码协议（headlessExitCode）：
 *   0 成功 / 1 配置参数错误 / 2 引擎致命错误 / 3 达最大轮次 / 4 预算耗尽 / 5 SIGINT 中断
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type AgentEvent } from '@delta/shared';
import { SessionService, resolveProviderFromEnv } from '@delta/core/session';
import { FILES, userConfigDir } from '@delta/core/paths';
import { modeSegment, type EngineMode, type RunContext } from '@delta/core/engine';
import { ModelRouter, UnavailableProvider, defaultModelFor } from '@delta/core/llm';
import { ToolRegistry } from '@delta/core/tools';
import { resolveEngine } from '@delta/core/plugins';
import { autoOnboardProject } from '@delta/core/onboarding';
import { createDesktopNotifier } from '@delta/core/notify';
import { GitIntegration } from '@delta/core/git';
import { McpManager, loadMcpConfig } from '@delta/core/mcp';
import { ensureExternalAdapters, isExternalModel } from '@delta/core/external';
import { assemblePrompt } from './prompt.js';
import { HookManager } from '@delta/core/hooks';
import { createRunFileLogger } from '@delta/core/logging';
import { describeImage, ImageError, prepareImages, type PreparedImage } from '@delta/core/media';
import { buildHeadlessReport, headlessExitCode, runHeadless } from '@delta/core/headless';
import { authorizeRun } from '@delta/core/gateway';
import { PermissionState } from '@delta/core/permissions';
import { BudgetManager } from '@delta/core/budget';
import {
  normalizeGitPolicy,
  normalizeMode,
  parseAllowTools,
  renderMemoryRecallBlock,
  resolvePermissionMode,
} from './shared.js';

export interface RunOptions {
  task?: string; // 位置参数（可多词）
  prompt?: string; // -p 别名（对齐 PRD `agent -p "任务" --json`）
  json?: boolean;
  output?: string;
  resume?: string;
  model?: string;
  provider?: string;
  permission?: string;
  yolo?: boolean;
  allow?: string;
  git?: string;
  maxTurns?: string;
  maxCost?: string;
  mode?: string;
  db?: string;
  /** F-25 多模态：图片附件路径（可重复传 --image a.png --image b.jpg） */
  image?: string[];
  /** 恢复当前会话未完成的 Plan（需配合 -r 与 plan/multi 模式） */
  continuePlan?: boolean;
}

export async function runHeadlessCommand(opts: RunOptions): Promise<void> {
  let task = (opts.prompt ?? (Array.isArray(opts.task) ? opts.task.join(' ') : opts.task) ?? '').trim();
  if (!task && opts.continuePlan) task = '继续';
  if (!task) {
    console.error('✘ 缺少任务描述。用法：delta run "任务描述"（或 delta run -p "任务" --json）');
    process.exitCode = 1;
    return;
  }

  // provider（失败 → 退出码 1）
  // F-55：外部会话（cli:/acp: 前缀虚拟 model）本就无 Provider Key 可解析——入口先按
  // 显式 model / DELTA_MODEL 预判跳过解析；resume 会话的 model 可能落在 session 里，
  // session 就绪后还会按 session.model 复判（见下），以复判结果为准
  const isExternalInput = isExternalModel(opts.model ?? process.env.DELTA_MODEL ?? '');
  let provider;
  if (!isExternalInput) {
    try {
      provider = await resolveProviderFromEnv(opts.provider);
    } catch (e) {
      console.error(`✘ ${(e as Error).message}`);
      process.exitCode = 1;
      return;
    }
  }

  // MCP：~/.delta/mcp.json + .delta/mcp.json（项目级优先）
  const registry = new ToolRegistry();
  const mcp = new McpManager();
  for (const [name, cfg] of Object.entries(loadMcpConfig(process.cwd()))) {
    try {
      await mcp.connect(name, cfg);
      const n = await mcp.registerInto(name, registry);
      console.error(`✔ MCP ${name}：已接入 ${n} 个工具`);
    } catch (e) {
      console.error(`✘ MCP ${name} 连接失败（已跳过）：${(e as Error).message}`);
    }
  }

  // 会话
  const service = new SessionService(opts.db);
  const cwd = process.cwd();
  const project = service.ensureProject(cwd);
  let session = opts.resume
    ? typeof opts.resume === 'string'
      ? service.getSession(opts.resume)
      : service.latestSession(project.id)
    : undefined;
  if (opts.resume && !session) {
    console.error('✘ 未找到指定会话');
    process.exitCode = 1;
    service.close();
    return;
  }
  if (!session) {
    session = service.createSession(project.id, {
      title: `headless · ${task.slice(0, 40)}`,
      // 未显式指定模型时留空，运行期按解析出的 Provider 取默认（见 defaultModelFor）
      model: opts.model ?? process.env.DELTA_MODEL,
      mode: normalizeMode(opts.mode),
    });
  } else if (opts.model) {
    session = { ...session, model: opts.model };
  }
  service.recoverTasks(session.id);

  // F-55 复判：以 session.model 为准（覆盖 resume 命中外部会话 / 仅 DELTA_MODEL 带前缀等场景）
  const isExternal = isExternalModel(session.model || '');
  if (isExternal) {
    // 外部会话注入占位 Provider：chat() 一经迭代即抛 external_agent_no_llm，
    // 保持 RunContext.provider 必填契约（design-f55 §11.1）；此处不再解析环境 Key。
    // isExternal 为真时 session.model 必非空（正则对空串不命中），! 断言安全
    provider = new UnavailableProvider(session.model!);
  } else if (!provider) {
    // 入口预判为外部但最终会话是内置引擎（如 resume 未显式指定 model）：此处补解析
    try {
      provider = await resolveProviderFromEnv(opts.provider);
    } catch (e) {
      console.error(`✘ ${(e as Error).message}`);
      process.exitCode = 1;
      service.close();
      return;
    }
  }

  // F-55：外部会话启动前确保 adapter 已注册（Task 11 组合入口：detect 探测 →
  // StreamJsonExternalAdapter 工厂 → registry 注册）。探测失败静默（detect 内部不抛）；
  // adapter 未注册时映射引擎发 external_agent_not_found fatal error，走正常事件流。
  // 副作用：探测结果落 ~/.delta/external.json（design-f55 §10）
  if (isExternal) await ensureExternalAdapters();

  // F-34 项目 onboarding：新注册项目时同步扫描一次，生成静态记忆草案
  // （一次性成本可接受；失败静默——状态留在 pending，下次新项目启动重试）
  if (project.created) {
    if (isExternal) {
      // F-55：onboarding 扫描要调 provider.chat，外部会话无 LLM 后端，显式跳过（能力降级不弹错）
      console.error('外部会话：跳过项目 onboarding');
    } else {
      console.error('✨ 新项目已注册：开始 onboarding 扫描…');
      try {
        const r = await autoOnboardProject({
          projectRoot: cwd,
          provider,
          model: session.model || defaultModelFor(provider.id),
        });
        if (r && !r.skipped) {
          console.error(`✔ onboarding 草案已生成：${r.agentMdDraftPath}（用 \`delta onboarding confirm\` 采纳）`);
        }
      } catch {
        console.error('⚠ onboarding 扫描失败（已跳过，可稍后运行 `delta onboarding run`）');
      }
    }
  }

  // 提示词组装（7 层 + Skill 三层）
  const model = session.model || defaultModelFor(provider.id);
  const promptAssembly = await assemblePrompt({
    projectRoot: cwd,
    model,
    contextWindow: 200_000,
    tools: registry.definitions(),
  });

  // 架构收口 T4c：运行前门禁统一走 RunGateway（纯策略编排；本路径无注入依赖 =
  // 全部步骤放行，但权限归一与 RunPolicy 产出单点化——判据 2 的非交互一致口径）。
  // CLI 双 flag 语义仍在 resolvePermissionMode（入口参数层），gateway 只做归一与产出。
  // CLI 双 flag（--permission yolo + --yolo）本身即 resolvePermissionMode 的双重确认
  // 形式（缺一会被降级为 default），故 mode === 'yolo' 时视为已确认透传 gateway。
  const permissionMode = resolvePermissionMode(Boolean(opts.yolo), opts.permission);
  const gate = await authorizeRun({
    origin: isExternal ? 'external' : 'chat',
    sessionId: session.id,
    projectId: project.id,
    model: session.model || null,
    permissionMode,
    yoloConfirmed: permissionMode === 'yolo',
  });
  if (!gate.ok || !gate.policy) {
    console.error(`✘ 运行被门禁拒绝（${gate.reason}）：${gate.message}`);
    process.exitCode = 1;
    service.close();
    return;
  }

  // 权限 / 记忆召回
  // 恢复既有会话时，sessions.mode 是缺省执行模式；显式 --mode 仍可覆盖
  const engineMode: EngineMode = normalizeMode(opts.mode ?? session.mode);
  if (opts.continuePlan) {
    const active = service.planRuns.active(session.id);
    if (engineMode === 'react') {
      console.error('✘ --continue-plan 仅支持 plan / multi 模式');
      process.exitCode = 1;
      service.close();
      return;
    }
    if (!active || active.mode !== engineMode) {
      console.error('✘ 当前会话没有对应模式的可恢复计划');
      process.exitCode = 1;
      service.close();
      return;
    }
  }
  const perms = new PermissionState({
    mode: gate.policy.permissionMode,
    allowlist: parseAllowTools(opts.allow),
  });
  const memoryBlock = renderMemoryRecallBlock(service.memory, task, [
    'global',
    `project:${project.id}`,
    `session:${session.id}`,
  ]);

  const budget = new BudgetManager(
    opts.maxCost ? { maxCostUsd: Number(opts.maxCost) || 0.7 } : {},
  );

  // E-1 子代理模型路由：命中 F-32 routing 的 subagent 规则时子代理走小模型；
  // 目标 provider 构建失败 / 规则缺失 → 回退主模型（预算/用量仍回写任务预算，口径不变）
  // F-55：外部会话无内置子代理运行时，路由不解析、subagent 不注入（能力显式降级）
  let subProvider = provider;
  let subModel = model;
  if (!isExternal) {
    try {
      const r = new ModelRouter().resolve('subagent');
      if (r) {
        if (r.provider) {
          subProvider = await resolveProviderFromEnv(r.provider);
        }
        subModel = r.model;
      }
    } catch {
      // 回退主模型
    }
  }

  // F-42：压缩摘要（summarize kind）路由见下方 runLogFile 初始化之后——
  // 回退时需要 F-41 run log 做 debug 留档（AC-42-4），故解析延后到落盘句柄就绪

  // F-27 Hook 系统：加载用户级 + 项目级 hooks.json
  const hooks = HookManager.load(cwd);

  const baseCtx: RunContext = {
    sessionId: session.id,
    projectId: project.id,
    mode: engineMode,
    model,
    systemPrompt: promptAssembly.parts.staticText,
    systemPromptParts: {
      staticText: promptAssembly.parts.staticText,
      dynamicText: [promptAssembly.parts.dynamicText, memoryBlock, modeSegment(engineMode)]
        .filter((t) => t.length > 0)
        .join('\n\n'),
    },
    dynamicProvider: promptAssembly.refreshDynamic,
    maxTurns: Number(opts.maxTurns) || 50,
    signal: new AbortController().signal, // runHeadless 覆盖
    provider,
    registry,
    toolContext: {
      projectRoot: cwd,
      signal: new AbortController().signal,
      sessionId: session.id,
      projectId: project.id,
      memory: service.memory,
      changes: service.changes,
      confirm: async () => ({ kind: 'allow' }), // runHeadless 覆盖为自动拒绝
      askUser: async () => '',
      todos: [],
      skills: promptAssembly.skills,
      permissions: perms,
      // F-26 子代理即工具：注入父注册表与子代理运行时（只读隔离，用量回写任务预算）
      registry,
      // F-55：外部会话不注入 subagent（黑盒 CLI 无法承载内置子代理语义）
      ...(isExternal
        ? {}
        : {
            subagent: {
              provider: subProvider,
              model: subModel,
              budget,
              budgetConfig: budget.config,
              windowTokens: 200_000,
              depth: 0,
            },
          }),
      // F-27 Hook 系统：PreToolUse（可阻断）/ PostToolUse（记录）
      hooks,
    },
    budget,
    windowTokens: 200_000,
    plan: opts.continuePlan ? { resume: true } : undefined,
    tasks: service.tasks,
    // F-55 会话续跑（§8）：外部会话注入 resume 令牌（CLI 侧 session id 只作令牌，
    // 不读其历史文件——单一权威规则）与 external_session 上报持久化回调
    ...(session.external_id && session.external_agent
      ? { externalResume: { externalId: session.external_id, agentId: session.external_agent } }
      : {}),
    onExternalSession: (externalId) => {
      try {
        // 外部会话 model 恒非空（isExternalModel 前缀判定才进外部引擎路径），直接透传
        service.setSessionExternal(session.id, externalId, session.model);
      } catch {
        // 持久化失败不阻塞运行（降级路径可重建上下文）
      }
    },
  };

  // SIGINT/SIGTERM → 中断（退出码 5）
  const external = new AbortController();
  const onSignal = () => external.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  // F-27 SessionStart 钩子（旁路触发，不阻塞主流程）
  void hooks.emit('SessionStart', { sessionId: session.id, projectId: project.id });

  // 进度输出：文本流到 stdout（人类模式）；工具/系统行到 stderr（两模式都有）
  let streamed = false;

  // F-41 运行日志留档：~/.delta/logs/runs/<YYYYMMDD-HHmmss>-<sessionId8>.log
  // （cron spawn 子进程即 delta run，自动获得同一份留档；写入失败静默，不影响主流程）
  const stamp = new Date();
  const pad = (n: number): string => String(n).padStart(2, '0');
  const runLogName = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}-${session.id.slice(0, 8)}.log`;
  const runLogFile = createRunFileLogger(path.join(userConfigDir(), FILES.logsDir, 'runs'), runLogName);
  runLogFile.log(`# delta run 留档  ${stamp.toISOString()}`);
  runLogFile.log(`# 任务：${task}`);
  runLogFile.log(`# 模式：${engineMode}  会话：${session.id}`);

  // F-42：压缩摘要（summarize kind）路由——命中规则时压缩摘要走小模型，用量按 aux model 归因；
  // 规则缺失 / 目标 provider 构建失败 → 回退主模型（与 subagent 路由降级语义一致），
  // 回退时以 debug 级别写入留档（AC-42-4）
  // F-55：外部会话上下文由 CLI 进程自管，delta 侧无压缩摘要，路由不解析、不注入
  if (!isExternal) {
    let summarizeTarget: ReturnType<ModelRouter['resolve']>;
    try {
      summarizeTarget = new ModelRouter().resolve('summarize');
    } catch {
      summarizeTarget = undefined;
    }
    if (summarizeTarget) {
      try {
        baseCtx.summarizeRoute = {
          provider: summarizeTarget.provider ? await resolveProviderFromEnv(summarizeTarget.provider) : provider,
          model: summarizeTarget.model,
        };
      } catch (e) {
        runLogFile.log(
          `[DEBUG] summarize 路由目标不可用（provider=${summarizeTarget.provider ?? '主'}，model=${summarizeTarget.model}）→ 回退主模型：${(e as Error).message}`,
        );
      }
    }
  }
  const onEvent = (ev: AgentEvent) => {
    if (!opts.json && ev.type === 'text_delta') {
      process.stdout.write(ev.text);
      streamed = true;
      return;
    }
    if (ev.type === 'tool_call_start') {
      const args = ev.call.args ?? {};
      const brief = JSON.stringify(args);
      runLogFile.log(`⚙ ${ev.call.name}${brief.length > 160 ? ` ${brief.slice(0, 160)}…` : ` ${brief}`}`);
      console.error(`⚙ ${ev.call.name}${brief.length > 160 ? ` ${brief.slice(0, 160)}…` : ` ${brief}`}`);
    } else if (ev.type === 'tool_result') {
      runLogFile.log(`${ev.result.ok ? '✔' : '✘'} ${ev.call.name}（${ev.ms}ms）`);
      console.error(`${ev.result.ok ? '✔' : '✘'} ${ev.call.name}（${ev.ms}ms）`);
    } else if (ev.type === 'budget_alert') {
      const line = `⚠ 预算告警：${(ev.level * 100).toFixed(0)}%（token ${(ev.usedTokenPct * 100).toFixed(0)}% / 费用 ${(ev.usedCostPct * 100).toFixed(0)}%）`;
      runLogFile.log(line);
      console.error(line);
    } else if (ev.type === 'compact_done') {
      runLogFile.log(`🗜 上下文压缩：${ev.beforeTokens} → ${ev.afterTokens} tokens`);
      console.error(`🗜 上下文压缩：${ev.beforeTokens} → ${ev.afterTokens} tokens`);
    } else if (ev.type === 'error') {
      runLogFile.log(`${ev.fatal ? '✘' : '⚠'} 引擎错误：${ev.message}`);
    }
  };

  // F-25 多模态：加载图片附件（失败 → 退出码 1）
  let images: PreparedImage[] = [];
  if (opts.image?.length) {
    try {
      images = prepareImages(opts.image);
      for (const img of images) console.error(`🖼 ${describeImage(img)}`);
    } catch (e) {
      console.error(`✘ ${(e instanceof ImageError ? e.message : (e as Error).message)}`);
      process.exitCode = 1;
      return;
    }
  }

  const outcome = await runHeadless(
    { base: baseCtx, service, engine: resolveEngine(engineMode, session.model), externalSignal: external.signal, onEvent },
    task,
    images,
  );

  // F-41：结束状态留档
  runLogFile.log(`# 结束：${outcome.status}（轮次 ${outcome.turns}，${outcome.durationMs}ms）`);
  runLogFile.log(
    `# 用量：in ${outcome.usage.inputTokens} / out ${outcome.usage.outputTokens} / $${outcome.usage.costUsd.toFixed(4)}`,
  );
  if (outcome.error) runLogFile.log(`# 错误：${outcome.error}`);
  runLogFile.log(`# 工具调用 ${outcome.toolCalls.length} 次，留档文件：${runLogFile.path}`);

  // F-33 桌面通知：长任务结束（旁路 fire-and-forget；enabled/onDone/minDurationMs 在 notifier 内判定；
  // detached spawn 使本进程退出后子进程仍可完成弹窗，CI 无桌面环境时发送失败静默）
  try {
    createDesktopNotifier({ projectRoot: cwd }).notifyDone({
      status: outcome.status,
      durationMs: outcome.durationMs,
      summary: outcome.result,
    });
  } catch {
    // 通知失败不影响结果输出
  }

  // F-24 git auto：任务成功结束后提交本会话记录在案的文件变更
  if (normalizeGitPolicy(opts.git) === 'auto' && outcome.status === 'completed') {
    try {
      const git = new GitIntegration(cwd, { mode: 'auto' });
      const out = await git.autoCommitChanges(session.id, service.changes, task);
      if (out.ok && out.hash) console.error(`⎇ 已自动提交 ${out.hash}（仅本会话变更的文件）`);
      else if (out.reason && out.reason !== 'nothing to commit for recorded paths') {
        console.error(`⎇ 自动提交跳过：${out.reason}`);
      }
    } catch {
      // 自动提交失败不影响结果
    }
  }

  process.off('SIGINT', onSignal);
  process.off('SIGTERM', onSignal);

  // F-27 生命周期收尾：Stop（单次任务结束）+ SessionEnd（进程结束）
  try {
    await hooks.emit('Stop', { sessionId: session.id, projectId: project.id });
    await hooks.emit('SessionEnd', { sessionId: session.id, projectId: project.id });
  } catch {
    // 生命周期钩子失败不影响结果
  }

  await mcp.disconnectAll();
  service.close();

  // ── 输出 ──
  const payload = opts.json ? JSON.stringify(buildHeadlessReport(outcome), null, 2) : outcome.result;
  if (opts.json) {
    if (streamed) console.error(); // 分隔 stderr 进度
    console.log(payload);
  } else {
    if (streamed) console.log(); // 收尾换行
    else console.log(payload);
  }
  if (opts.output) {
    fs.writeFileSync(opts.output, payload + '\n', 'utf8');
    console.error(`✔ 结果已写入 ${opts.output}`);
  }

  process.exitCode = headlessExitCode(outcome.status);
}

