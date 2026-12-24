import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockDom } from './mock-dom.mjs';
import { backendHarness } from './backend-harness.mjs';
import { extractContextBreakdown } from '../backend/metrics/context.mjs';
import { ContextWindowWidget } from '../src/components/widgets/ContextWindowWidget.js';
import { positionFloatingPopup } from '../src/core/geometry.js';
import { isEquivalentTelemetry } from '../src/store/telemetryReconcile.js';
import { i18nStore, setI18nLanguage } from '../src/i18n/index.js';

test('extractContextBreakdown parses skills, user_rules, mcp_servers (ignoring code fences), systemTools, and systemPrompt details', () => {
  const breakdown = extractContextBreakdown({
    chatStartMetadata: {
      contextWindowMetadata: {
        tokenBreakdown: {
          totalTokens: 28_000,
          groups: [
            {
              type: 'TOKEN_TYPE_SYSTEM_PROMPT',
              name: 'System Prompt',
              numTokens: 3_000,
              children: [
                { name: 'identity', numTokens: 200 },
                { name: 'terminal_sandbox', numTokens: 1_800 },
                { name: 'artifacts', numTokens: 1_000 },
              ],
            },
            {
              type: 'TOKEN_TYPE_SUBAGENTS',
              name: 'Subagents',
              numTokens: 2_200,
              children: [{ name: 'subagents', numTokens: 2_200 }],
            },
            {
              type: 'TOKEN_TYPE_PLUGINS',
              name: 'Plugins',
              numTokens: 1_300,
              children: [{ name: 'featured_plugins', numTokens: 1_300 }],
            },
            { type: 'TOKEN_TYPE_SKILLS', name: 'Skills', numTokens: 2_400 },
            { type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 2_000 },
            { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'Mcp Tools', numTokens: 600 },
            {
              type: 'TOKEN_TYPE_TOOLS',
              name: 'Tools',
              numTokens: 6_500,
              children: [
                { name: 'swarm', numTokens: 2_500 },
                { name: 'edit_file', numTokens: 1_500 },
                { name: 'run_command', numTokens: 1_200 },
                { name: 'mcp_gradio_predict', numTokens: 1_300 },
              ],
            },
            {
              type: 'TOKEN_TYPE_CHAT_MESSAGES',
              name: 'Chat Messages',
              numTokens: 10_000,
              children: [
                { name: '1: USER_INPUT', numTokens: 1_000 },
                { name: '2: PLANNER_RESPONSE', numTokens: 3_000 },
                { name: '3: GENERIC', numTokens: 6_000 },
              ],
            },
          ],
        },
      },
    },
    promptSections: [
      {
        title: 'skills',
        tokenType: 'TOKEN_TYPE_SKILLS',
        content: [
          '<skills>',
          'Available skills:',
          '- agy-customizations (C:\\Users\\dev\\.gemini\\antigravity\\builtin\\skills\\agy-customizations\\SKILL.md): Guide to customizations.',
          '- dispatch (C:\\Users\\dev\\.gemini\\config\\plugins\\foreman\\skills\\dispatch\\SKILL.md): Hand off coding work to Codex or review.',
          '- git-commit-writing (C:\\Users\\dev\\.gemini\\config\\skills\\git-commit-writing\\SKILL.md): Clean net-diff Git commits.',
          '- host-i18n-sync (f:\\repo\\.agents\\skills\\host-i18n-sync\\SKILL.md): Sync host language packs.',
          '</skills>',
        ].join('\n'),
      },
      {
        title: 'user_rules',
        tokenType: 'TOKEN_TYPE_RULES',
        content: [
          '<user_rules>',
          '<RULE[user_global]>',
          'Always write concise production code. '.repeat(20),
          '</RULE[user_global]>',
          '<RULE[C:\\Users\\dev\\.gemini\\config\\plugins\\foreman\\rules\\AGENTS.md]>',
          'Foreman is enabled for this conversation.',
          '</RULE[C:\\Users\\dev\\.gemini\\config\\plugins\\foreman\\rules\\AGENTS.md]>',
          '</user_rules>',
        ].join('\n'),
      },
      {
        title: 'mcp_servers',
        tokenType: 'TOKEN_TYPE_MCP_TOOLS',
        content: [
          '<mcp_servers>',
          'Format example:',
          '```',
          '# <serverName>',
          'Eager:',
          '<toolName>',
          'Lazy:',
          '<toolName>',
          '```',
          '# gradio',
          'Eager:',
          'mcp_gradio_predict',
          'Lazy:',
          'gradio_list_spaces',
          '# usage-monitor_host',
          '</mcp_servers>',
        ].join('\n'),
      },
    ],
    tools: [
      { name: 'run_command', description: 'Run command' },
      { name: 'mcp_gradio_predict', serverName: 'gradio', description: 'Predict via Gradio' },
    ],
  });

  assert.ok(breakdown?.details);
  const { skills, userRules, mcpTools, systemTools, systemPrompt } = breakdown.details;

  // Skills: 4 parsed with accurate scope classification
  assert.equal(skills.length, 4);
  const bySkill = new Map(skills.map((s) => [s.name, s]));
  assert.equal(bySkill.get('agy-customizations')?.scope, 'builtin');
  assert.equal(bySkill.get('dispatch')?.scope, 'plugin');
  assert.equal(bySkill.get('dispatch')?.pluginName, 'foreman');
  assert.equal(bySkill.get('git-commit-writing')?.scope, 'global');
  assert.equal(bySkill.get('host-i18n-sync')?.scope, 'workspace');
  assert.ok(skills.every((s) => s.tokens > 0));

  // User rules: 2 blocks, user_global much larger than foreman/AGENTS.md
  assert.equal(userRules.length, 2);
  assert.equal(userRules[0].name, 'user_global');
  assert.equal(userRules[0].scope, 'global');
  assert.equal(userRules[1].name, 'foreman/AGENTS.md');
  assert.equal(userRules[1].scope, 'plugin');
  assert.ok(userRules[0].tokens > userRules[1].tokens);

  // MCP tools: ignores `<serverName>` example block, merges gradio eager/lazy + usage-monitor_host
  assert.equal(mcpTools.some((m) => m.name.includes('serverName')), false);
  const byMcp = new Map(mcpTools.map((m) => [m.name, m]));
  assert.ok(byMcp.has('gradio'));
  assert.ok(byMcp.has('usage-monitor_host'));
  assert.equal(byMcp.get('gradio').toolCount, 2);
  assert.deepEqual(
    byMcp.get('gradio').subItems.slice().sort(),
    ['gradio_list_spaces', 'mcp_gradio_predict']
  );
  assert.ok(byMcp.get('gradio').tokens >= 1300);

  // System tools: official exact counts excluding MCP tool
  assert.equal(systemTools.length, 3);
  assert.equal(systemTools[0].name, 'swarm');
  assert.equal(systemTools[0].tokens, 2500);
  assert.equal(systemTools[0].exact, true);

  // System prompt: official exact counts including subagents + featured_plugins
  assert.equal(systemPrompt.length, 5);
  assert.equal(systemPrompt[0].name, 'subagents');
  assert.equal(systemPrompt[0].tokens, 2200);
  assert.equal(systemPrompt[0].exact, true);
  assert.ok(systemPrompt.some((p) => p.name === 'featured_plugins' && p.tokens === 1300));
});

test('telemetry-builder scales channelDetails, survives compaction, and ContextWindowWidget renders dotted legend underline + custom hover popovers', async (t) => {
  const convId = 'conv-ctx-details-1';
  const step0 = {
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-04T01:00:00Z',
      finishedGeneratingAt: '2026-12-04T01:00:04Z',
      sourceTrajectoryStepInfo: { stepIndex: 2 },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M427',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '4000',
        cacheReadTokens: '24000',
        outputTokens: '1200',
      },
    },
  };
  const h = backendHarness({
    clock: () => Date.parse('2026-12-04T01:00:10Z'),
    summaries: {
      [convId]: {
        summary: 'Context details test',
        stepCount: 1,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-04T01:00:04Z',
      },
    },
    trajectories: {
      [convId]: {
        numTotalSteps: 1,
        trajectory: {
          steps: [step0],
          generatorMetadata: [
            {
              stepIndices: [2],
              chatModel: {
                responseModel: 'gemini-4-carbon',
                chatStartMetadata: {
                  contextWindowMetadata: {
                    estimatedTokensUsed: 28_000,
                    maxContextTokens: 256_000,
                    tokenBreakdown: {
                      totalTokens: 28_000,
                      groups: [
                        {
                          type: 'TOKEN_TYPE_SYSTEM_PROMPT',
                          name: 'System Prompt',
                          numTokens: 4_000,
                          children: [{ name: 'terminal_sandbox', numTokens: 4_000 }],
                        },
                        { type: 'TOKEN_TYPE_SKILLS', name: 'Skills', numTokens: 3_000 },
                        { type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 2_000 },
                        { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'Mcp Tools', numTokens: 500 },
                        {
                          type: 'TOKEN_TYPE_TOOLS',
                          name: 'Tools',
                          numTokens: 6_500,
                          children: [{ name: 'run_command', numTokens: 6_500 }],
                        },
                        {
                          type: 'TOKEN_TYPE_CHAT_MESSAGES',
                          name: 'Chat Messages',
                          numTokens: 12_000,
                          children: [
                            { name: '1: USER_INPUT', numTokens: 2_000 },
                            { name: '2: GENERIC', numTokens: 10_000 },
                          ],
                        },
                      ],
                    },
                  },
                },
                promptSections: [
                  {
                    title: 'skills',
                    tokenType: 'TOKEN_TYPE_SKILLS',
                    content:
                      '<skills>\nAvailable skills:\n- dispatch (C:\\Users\\u\\.gemini\\config\\plugins\\foreman\\skills\\dispatch\\SKILL.md): Dispatch agent.\n- plugin (C:\\Users\\u\\.gemini\\antigravity\\builtin\\skills\\plugin\\SKILL.md): Plugin guide.\n</skills>',
                  },
                  {
                    title: 'user_rules',
                    tokenType: 'TOKEN_TYPE_RULES',
                    content: '<user_rules>\n<RULE[user_global]>Rule text</RULE[user_global]>\n</user_rules>',
                  },
                  {
                    title: 'mcp_servers',
                    tokenType: 'TOKEN_TYPE_MCP_TOOLS',
                    content: '<mcp_servers>\n# powershell\n# usage-monitor_host\n</mcp_servers>',
                  },
                ],
              },
            },
          ],
        },
      },
    },
  });

  const payload = await h.buildTelemetryPayloadInternal(convId);
  const ctx = payload.activeConversation.context;
  assert.ok(ctx.channelDetails);
  assert.equal(ctx.channelDetails.skills.length, 2);
  assert.equal(ctx.channelDetails.userRules.length, 1);
  assert.equal(ctx.channelDetails.mcpTools.length, 2);
  assert.equal(ctx.channelDetails.systemTools.length, 1);
  assert.equal(ctx.channelDetails.systemPrompt.length, 1);

  // isEquivalentTelemetry detects channelDetails appearing with identical token totals
  const withoutDetails = {
    ...payload,
    activeConversation: {
      ...payload.activeConversation,
      context: { ...ctx, channelDetails: undefined },
    },
  };
  assert.equal(isEquivalentTelemetry(withoutDetails, payload), false);

  // UI: dotted underline only on detail-backed legend labels + custom hover popovers without native title
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origLocale = i18nStore.getState().locale;
  const { document } = createMockDom();
  globalThis.document = document;
  globalThis.window = {
    innerWidth: 960,
    innerHeight: 720,
    addEventListener() {},
    removeEventListener() {},
  };
  setI18nLanguage('zh-CN');
  let widget = null;
  let passiveWidget = null;
  t.after(() => {
    widget?.destroy?.();
    passiveWidget?.destroy?.();
    setI18nLanguage(origLocale);
    globalThis.document = origDoc;
    globalThis.window = origWin;
  });

  widget = ContextWindowWidget({ interactiveInspector: true });
  widget.refs.update({ data: payload });

  const findLegend = (key) =>
    widget.el.querySelectorAll('.legend-item').find((el) => el.getAttribute('data-ch-key') === key);

  const skillsLegend = findLegend('skills');
  const rulesLegend = findLegend('userRules');
  const mcpLegend = findLegend('mcpTools');
  const sysToolsLegend = findLegend('systemTools');
  const sysPromptLegend = findLegend('systemPrompt');
  const toolResultsLegend = findLegend('toolResults');

  // Detail-backed static channels have dotted underline (.has-detail), dynamic channels do not
  assert.equal(skillsLegend.querySelector('.legend-label').classList.contains('has-detail'), true);
  assert.equal(rulesLegend.querySelector('.legend-label').classList.contains('has-detail'), true);
  assert.equal(mcpLegend.querySelector('.legend-label').classList.contains('has-detail'), true);
  assert.equal(sysToolsLegend.querySelector('.legend-label').classList.contains('has-detail'), true);
  assert.equal(sysPromptLegend.querySelector('.legend-label').classList.contains('has-detail'), true);
  assert.equal(toolResultsLegend.querySelector('.legend-label').classList.contains('has-detail'), false);
  assert.equal(skillsLegend.getAttribute('title'), null);
  assert.equal(toolResultsLegend.getAttribute('title'), null);

  // Hovering empty legend row whitespace must NOT trigger popover; ONLY hovering the dotted text label triggers it
  const popEl = widget.refs.hoverPopoverEl;
  const skillsLabel = skillsLegend.querySelector('.legend-label');
  const rulesLabel = rulesLegend.querySelector('.legend-label');
  const mcpLabel = mcpLegend.querySelector('.legend-label');
  const toolResultsLabel = toolResultsLegend.querySelector('.legend-label');

  skillsLegend.dispatchEvent({ type: 'mouseenter', target: skillsLegend });
  assert.equal(popEl.hidden, true, 'row whitespace hover must not open detail popover');

  skillsLabel.dispatchEvent({ type: 'mouseenter', target: skillsLabel });
  assert.equal(popEl.hidden, false);
  assert.equal(popEl.classList.contains('is-open'), true);
  assert.equal(popEl.classList.contains('is-interactive'), true);
  assert.match(popEl.textContent, /Skill.*2/);
  assert.match(popEl.textContent, /dispatch/);
  assert.match(popEl.textContent, /插件:foreman/);
  assert.match(popEl.textContent, /plugin/);
  assert.match(popEl.textContent, /内置/);
  assert.doesNotMatch(popEl.textContent, /SKILL\.md/);

  // Hovering userRules text label shows user_global
  rulesLabel.dispatchEvent({ type: 'mouseenter', target: rulesLabel });
  assert.match(popEl.textContent, /user_global/);
  assert.match(popEl.textContent, /全局/);

  // Hovering mcpTools text label shows injected MCP servers
  mcpLabel.dispatchEvent({ type: 'mouseenter', target: mcpLabel });
  assert.match(popEl.textContent, /powershell/);
  assert.match(popEl.textContent, /usage-monitor_host/);

  // Leaving mcpTools label closes popover cleanly, and hovering non-detail text (toolResults) does NOT pop up
  mcpLabel.dispatchEvent({ type: 'mouseleave', target: mcpLabel });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(popEl.hidden, true);
  toolResultsLabel.dispatchEvent({ type: 'mouseenter', target: toolResultsLabel });
  assert.equal(popEl.hidden, true, 'channels without dotted detail underline must not trigger popup on text hover');

  // Hovering context progress bar segment shows custom popover without native title
  const skillsSeg = widget.refs.ctxSegmentBar.refs.segments.find(
    (s) => s.getAttribute('data-seg-key') === 'skills'
  );
  assert.ok(skillsSeg);
  assert.equal(skillsSeg.getAttribute('title'), null);
  skillsSeg.dispatchEvent({ type: 'mouseenter', target: skillsSeg, clientX: 160 });
  assert.equal(popEl.hidden, false);
  assert.equal(popEl.classList.contains('is-open'), true);
  assert.equal(popEl.classList.contains('is-interactive'), false);
  assert.match(popEl.textContent, /Skill/);
  assert.match(popEl.textContent, /已注入 2 项/);
  skillsSeg.dispatchEvent({ type: 'mouseleave', target: skillsSeg });
  assert.equal(popEl.hidden, true);

  // English locale switches scope tags & summary text cleanly
  setI18nLanguage('en-US');
  widget.refs.update({ data: payload });
  skillsLabel.dispatchEvent({ type: 'mouseenter', target: skillsLabel });
  assert.match(popEl.textContent, /Plugin:foreman/);
  assert.match(popEl.textContent, /Built-in/);

  // Non-interactive hover-capsule mode omits hoverPopover cleanly
  passiveWidget = ContextWindowWidget({ interactiveInspector: false });
  passiveWidget.refs.update({ data: payload });
  assert.equal(passiveWidget.refs.hoverPopoverEl, undefined);
});

test('positionFloatingPopup clamps maxHeight to available side space so rich hover popovers never overlap their anchor label', () => {
  const origWin = globalThis.window;
  globalThis.window = { innerWidth: 420, innerHeight: 360 };
  try {
    const hostRect = { left: 10, top: 80, right: 410, bottom: 340, width: 400, height: 260 };
    const anchorRect = { left: 180, top: 200, right: 240, bottom: 218, width: 60, height: 18 };
    const hostEl = {
      parentNode: null,
      getBoundingClientRect: () => hostRect,
    };
    const anchorEl = {
      getBoundingClientRect: () => anchorRect,
    };
    const classSet = new Set();
    const popupEl = {
      style: {},
      offsetWidth: 260,
      offsetHeight: 260,
      scrollHeight: 260,
      hasAttribute: () => false,
      getBoundingClientRect: () => ({ left: 180, top: 0, right: 440, bottom: 260, width: 260, height: 260 }),
      classList: {
        contains: (c) => classSet.has(c),
        toggle: (c, v) => (v ? classSet.add(c) : classSet.delete(c)),
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
      },
    };

    positionFloatingPopup(hostEl, anchorEl, popupEl, {
      margin: 6,
      gap: 6,
      maxHeight: 240,
      align: 'left',
      preferAbove: true,
    });

    const maxH = Number.parseFloat(popupEl.style.maxHeight);
    const relTop = Number.parseFloat(popupEl.style.top);
    const absTop = hostRect.top + relTop;
    const absBottom = absTop + maxH;
    assert.equal(classSet.has('is-above'), true);
    assert.ok(maxH <= anchorRect.top - 6 - 6, `maxHeight (${maxH}) must fit cleanly above anchor`);
    assert.ok(absBottom <= anchorRect.top - 6, `popup bottom (${absBottom}) must not overlap anchor top (${anchorRect.top})`);
  } finally {
    globalThis.window = origWin;
  }
});

test('Issue #148: multi-image and large tool-output breakdowns (<0.5 ratio) rescale to API prompt tokens while anchoring static channels, surviving 5-min cache expiry, and rejecting omitted-cache partial gateways', async () => {
  const mkBreakdownGroups = ({ toolResults = 455_900, assistant = 60_500, checkpoint = 10_000 } = {}) => [
    { type: 'TOKEN_TYPE_SYSTEM_PROMPT', name: 'System Prompt', numTokens: 8_800 },
    { type: 'TOKEN_TYPE_TOOLS', name: 'Tools', numTokens: 9_600 },
    { type: 'TOKEN_TYPE_RULES', name: 'Rules', numTokens: 7_700 },
    { type: 'TOKEN_TYPE_SKILLS', name: 'Skills', numTokens: 3_500 },
    { type: 'TOKEN_TYPE_MCP_TOOLS', name: 'Mcp Tools', numTokens: 124 },
    {
      type: 'TOKEN_TYPE_CHAT_MESSAGES',
      name: 'Chat Messages',
      numTokens: checkpoint + toolResults + assistant,
      children: [
        ...(checkpoint > 0 ? [{ name: '199: CHECKPOINT', numTokens: checkpoint }] : []),
        ...(toolResults > 0 ? [{ name: '250: VIEW_FILE', numTokens: toolResults }] : []),
        ...(assistant > 0 ? [{ name: '252: PLANNER_RESPONSE', numTokens: assistant }] : []),
      ],
    },
  ];

  // Reproduce screenshot & Issue #148 scenario:
  // #199 compaction -> #200 clean post-compaction anchor (29,400 API vs 39,724 offline = 0.740) ->
  // #253 heavy screenshot/tool-output turn (199,200 API prompt + 1,650 output = 200,850 vs 556,124 offline = 0.358 < 0.5),
  // even when trailing generatorMetadata uses stepIndices: []
  const cid = 'conv-issue-148-multi-image';
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_CHECKPOINT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-12-11T01:17:49Z',
        completedAt: '2026-12-11T01:17:52Z',
        sourceTrajectoryStepInfo: { stepIndex: 199 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M427',
          apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          inputTokens: '5900',
          cacheReadTokens: '440800',
          outputTokens: '8600',
          responseOutputTokens: '8600',
        },
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-12-11T01:18:57Z',
        completedAt: '2026-12-11T01:19:00Z',
        sourceTrajectoryStepInfo: { stepIndex: 200 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M427',
          apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          inputTokens: '29400',
          cacheReadTokens: '0',
          outputTokens: '265',
        },
      },
      plannerResponse: { response: 'starting frontend inspection', toolCalls: [{ name: 'read_file' }] },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: {
        createdAt: '2026-12-11T01:27:17Z',
        completedAt: '2026-12-11T01:27:26Z',
        sourceTrajectoryStepInfo: { stepIndex: 253 },
        modelUsage: {
          model: 'MODEL_PLACEHOLDER_M427',
          apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
          inputTokens: '3300',
          cacheReadTokens: '195900',
          outputTokens: '1650',
        },
      },
      plannerResponse: { response: 'done inspecting screenshots' },
    },
  ];
  const generatorMetadata = [
    {
      stepIndices: [200],
      chatModel: {
        responseModel: 'gemini-4-neon',
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 39_724,
            maxContextTokens: 512_000,
            tokenBreakdown: {
              groups: mkBreakdownGroups({ toolResults: 0, assistant: 0, checkpoint: 10_000 }),
            },
          },
        },
      },
    },
    {
      stepIndices: [],
      chatModel: {
        responseModel: 'gemini-4-neon',
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 556_124,
            maxContextTokens: 512_000,
            tokenBreakdown: {
              groups: mkBreakdownGroups({ toolResults: 455_900, assistant: 60_500, checkpoint: 10_000 }),
            },
          },
        },
      },
    },
  ];

  const h = backendHarness({
    summaries: {
      [cid]: {
        annotations: { title: 'Frontend And Commercialization Update' },
        stepCount: 3,
        lastModifiedTime: '2026-12-11T01:27:26Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
      },
    },
    trajectories: {
      [cid]: { trajectory: { steps, generatorMetadata } },
    },
  });

  const p1 = await h.buildTelemetryPayloadInternal(cid);
  const ctx1 = p1.activeConversation.context;
  const latestRow = p1.activeConversation.recentSteps[0];

  // 1. Live Monitor context total matches Step Details single-step contextTokens (200,850, 39.2% of 512k, NOT 556.1k / 100%)
  assert.equal(latestRow.contextTokens, 200_850);
  assert.equal(ctx1.totalTokens, 200_850);
  assert.equal(ctx1.usedPct, 39.2);
  assert.equal(p1.conversations[0].contextUsedPct, 39.2);

  // 2. Static + checkpoint channels remain anchored near their true ~29.4k post-compaction measurement (NOT crushed in half to ~14.2k)
  const anchorSum =
    ctx1.systemPromptTokens +
    ctx1.systemToolsTokens +
    ctx1.userRulesTokens +
    ctx1.skillsTokens +
    ctx1.mcpToolsTokens +
    ctx1.checkpointTokens;
  assert.ok(anchorSum >= 28_000 && anchorSum <= 30_500, `anchorSum=${anchorSum} should stay near ~29.4k`);
  assert.ok(ctx1.toolResultsTokens >= 145_000 && ctx1.toolResultsTokens <= 156_000, `toolResults=${ctx1.toolResultsTokens}`);
  const sum10 =
    anchorSum +
    ctx1.userInputTokens +
    ctx1.assistantTokens +
    ctx1.toolResultsTokens +
    ctx1.subagentTokens;
  assert.equal(sum10, 200_850);

  // 3. After a >5-min idle pause, Prompt Cache expires (cacheReadTokens = 0, inputTokens = 202,000 full prompt vs 560,124 offline):
  //    still rescales smoothly without spiking back to 560k!
  steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-11T01:35:00Z',
      completedAt: '2026-12-11T01:35:08Z',
      sourceTrajectoryStepInfo: { stepIndex: 255 },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M427',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '202000',
        cacheReadTokens: '0',
        outputTokens: '900',
      },
    },
    plannerResponse: { response: 'resumed after 8-min pause' },
  });
  generatorMetadata[1].stepIndices = [253];
  generatorMetadata.push({
    stepIndices: [255],
    chatModel: {
      responseModel: 'gemini-4-neon',
      chatStartMetadata: {
        contextWindowMetadata: {
          estimatedTokensUsed: 560_124,
          maxContextTokens: 512_000,
          tokenBreakdown: {
            groups: mkBreakdownGroups({ toolResults: 459_900, assistant: 60_500, checkpoint: 10_000 }),
          },
        },
      },
    },
  });
  h.state.summaries[cid].stepCount = 4;
  h.state.summaries[cid].lastModifiedTime = '2026-12-11T01:35:08Z';

  const p2 = await h.buildTelemetryPayloadInternal(cid);
  assert.equal(p2.activeConversation.context.totalTokens, 202_900);
  assert.equal(p2.activeConversation.context.usedPct, 39.6);

  // 4. Broken reverse-proxy omitting cacheReadTokens (inputTokens = 3,100 delta only, cacheReadTokens = 0 vs 564,124 offline):
  //    must NOT collapse the 200k+ context bar down to 3,100!
  steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-11T01:36:00Z',
      completedAt: '2026-12-11T01:36:05Z',
      sourceTrajectoryStepInfo: { stepIndex: 257 },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M427',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '3100',
        cacheReadTokens: '0',
        outputTokens: '500',
      },
    },
    plannerResponse: { response: 'partial proxy omitted cacheReadTokens' },
  });
  generatorMetadata.push({
    stepIndices: [257],
    chatModel: {
      responseModel: 'gemini-4-neon',
      chatStartMetadata: {
        contextWindowMetadata: {
          estimatedTokensUsed: 564_124,
          maxContextTokens: 512_000,
          tokenBreakdown: {
            groups: mkBreakdownGroups({ toolResults: 463_900, assistant: 60_500, checkpoint: 10_000 }),
          },
        },
      },
    },
  });
  h.state.summaries[cid].stepCount = 5;
  h.state.summaries[cid].lastModifiedTime = '2026-12-11T01:36:05Z';

  const p3 = await h.buildTelemetryPayloadInternal(cid);
  assert.equal(p3.activeConversation.context.totalTokens, 564_124);

  // 5. Subsequent auto-compaction inherits realistic anchored static channels (~21k–23k), not unscaled 29.7k or crushed 10.6k
  steps.pop();
  generatorMetadata.pop();
  steps.push({
    type: 'CORTEX_STEP_TYPE_CHECKPOINT',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: {
      createdAt: '2026-12-11T01:37:00Z',
      completedAt: '2026-12-11T01:37:06Z',
      sourceTrajectoryStepInfo: { stepIndex: 258 },
      modelUsage: {
        model: 'MODEL_PLACEHOLDER_M427',
        apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
        inputTokens: '2500',
        cacheReadTokens: '202000',
        outputTokens: '7200',
        responseOutputTokens: '7200',
      },
    },
  });
  h.state.summaries[cid].stepCount = 5;
  h.state.summaries[cid].lastModifiedTime = '2026-12-11T01:37:06Z';

  const p4 = await h.buildTelemetryPayloadInternal(cid);
  const ctx4 = p4.activeConversation.context;
  const inheritedStatic =
    ctx4.systemPromptTokens +
    ctx4.systemToolsTokens +
    ctx4.userRulesTokens +
    ctx4.skillsTokens +
    ctx4.mcpToolsTokens;
  assert.ok(inheritedStatic >= 20_500 && inheritedStatic <= 23_000, `inheritedStatic=${inheritedStatic}`);
  assert.equal(ctx4.checkpointTokens, 7_200);
  assert.equal(ctx4.totalTokens, inheritedStatic + 7_200);
});
