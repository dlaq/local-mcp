import { randomBytes } from "node:crypto";

export const ROOM_MODES = Object.freeze(["locked_master", "open_mention"]);
export const MEMBER_ROLES = Object.freeze(["master", "worker", "arbiter"]);
export const MEMBER_KINDS = Object.freeze(["bound_session", "template_session"]);

function makeId(prefix) {
  return `${prefix}_${randomBytes(6).toString("hex")}`;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

export function normalizeRoomAlias(raw, fallback = "bot") {
  const clean = String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || fallback;
}

export function buildRoomAnchorUri(roomId, seq) {
  const rid = String(roomId || "").trim();
  const n = Math.max(1, Number(seq) || 1);
  return `room://${rid}/msg/${n}`;
}

export function parseRoomAnchorUri(rawUri) {
  const text = String(rawUri || "").trim();
  const m = text.match(/^room:\/\/([a-zA-Z0-9_-]+)\/msg\/(\d+)$/i);
  if (!m) return null;
  return { roomId: m[1], seq: Number(m[2]) };
}

export function initGroupMeshTables(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS bot_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      engine TEXT NOT NULL DEFAULT 'auto',
      default_model TEXT NOT NULL DEFAULT '',
      default_effort TEXT NOT NULL DEFAULT '',
      sandbox_root TEXT NOT NULL DEFAULT '',
      mount_boundaries_json TEXT NOT NULL DEFAULT '[]',
      policy_md TEXT NOT NULL DEFAULT '',
      policy_ack_token TEXT NOT NULL DEFAULT '',
      role_prompt TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collab_rooms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'locked_master',
      master_member_id TEXT NOT NULL DEFAULT '',
      orchestrator_only INTEGER NOT NULL DEFAULT 0,
      chain_soft_limit INTEGER NOT NULL DEFAULT 10,
      chain_hard_limit INTEGER NOT NULL DEFAULT 50,
      status TEXT NOT NULL DEFAULT 'ready',
      active_chain_id TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_collab_rooms_updated ON collab_rooms(updated_at DESC, id);

    CREATE TABLE IF NOT EXISTS collab_room_members (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      alias TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'bound_session',
      role TEXT NOT NULL DEFAULT 'worker',
      device_id TEXT NOT NULL DEFAULT '',
      device_label TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL DEFAULT '',
      template_id TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      sandbox_roots_json TEXT NOT NULL DEFAULT '[]',
      policy_ack_token TEXT NOT NULL DEFAULT '',
      policy_acked INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'ready',
      current_task_id TEXT NOT NULL DEFAULT '',
      telemetry_json TEXT NOT NULL DEFAULT '{}',
      joined_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_room_members_room ON collab_room_members(room_id, joined_at ASC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_room_members_room_alias ON collab_room_members(room_id, lower(alias));

    CREATE TABLE IF NOT EXISTS collab_room_messages (
      room_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      msg_id TEXT NOT NULL UNIQUE,
      parent_seq INTEGER NOT NULL DEFAULT 0,
      anchor_uri TEXT NOT NULL,
      sender_kind TEXT NOT NULL DEFAULT 'human',
      sender_id TEXT NOT NULL DEFAULT '',
      sender_alias TEXT NOT NULL DEFAULT '',
      sender_device_id TEXT NOT NULL DEFAULT '',
      sender_engine TEXT NOT NULL DEFAULT '',
      sender_session_key TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'user',
      kind TEXT NOT NULL DEFAULT 'chat',
      content TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      mentions_json TEXT NOT NULL DEFAULT '[]',
      chain_id TEXT NOT NULL DEFAULT '',
      chain_step INTEGER NOT NULL DEFAULT 0,
      task_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'ok',
      telemetry_json TEXT NOT NULL DEFAULT '{}',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      PRIMARY KEY (room_id, seq)
    ) WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_room_messages_task ON collab_room_messages(task_id);
    CREATE INDEX IF NOT EXISTS idx_room_messages_chain ON collab_room_messages(chain_id, seq ASC);

    CREATE TABLE IF NOT EXISTS collab_triggers (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      name TEXT NOT NULL,
      trigger_type TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      builtin_key TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '{}',
      action_json TEXT NOT NULL DEFAULT '{}',
      last_fired_at TEXT NOT NULL DEFAULT '',
      fire_count INTEGER NOT NULL DEFAULT 0,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_collab_triggers_room ON collab_triggers(room_id, created_at ASC);

    CREATE TABLE IF NOT EXISTS collab_chains (
      chain_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL,
      root_seq INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      soft_limit INTEGER NOT NULL DEFAULT 10,
      hard_limit INTEGER NOT NULL DEFAULT 50,
      status TEXT NOT NULL DEFAULT 'active',
      dispatch_hashes_json TEXT NOT NULL DEFAULT '[]',
      arbiter_count INTEGER NOT NULL DEFAULT 0,
      last_verdict TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_collab_chains_room ON collab_chains(room_id, updated_at DESC);

    CREATE TABLE IF NOT EXISTS pending_questions (
      id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL DEFAULT '',
      session_key TEXT NOT NULL DEFAULT '',
      caller_agent TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL DEFAULT '',
      device_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      context_summary TEXT NOT NULL DEFAULT '',
      options_json TEXT NOT NULL DEFAULT '[]',
      multi_select INTEGER NOT NULL DEFAULT 0,
      allow_free_text INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'pending',
      answer_json TEXT NOT NULL DEFAULT '[]',
      answer_text TEXT NOT NULL DEFAULT '',
      answered_by TEXT NOT NULL DEFAULT '',
      answered_at TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pending_questions_status ON pending_questions(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_pending_questions_room ON pending_questions(room_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS room_kv_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );
  `);

  const ensureColumn = (table, column, ddl) => {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c && c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    }
  };
  ensureColumn("bot_templates", "restricted_sandbox", "restricted_sandbox INTEGER NOT NULL DEFAULT 0");
  ensureColumn("collab_room_members", "restricted_sandbox", "restricted_sandbox INTEGER NOT NULL DEFAULT 0");
}

export const DEFAULT_GLOBAL_POLICY_MD = [
  "# LocalMCP Workspace Policy (POLICY.md)",
  "",
  "1. After confirming POLICY_ACK, all enabled local capabilities (read, write, shell, agent collaboration) are unlocked by default.",
  "2. Never leak secrets, tokens, or private keys in logs, chat replies, or commits.",
  "3. Keep destructive filesystem or production mutations explicitly confirmed; use agent_notify(action=\"ask_user\") asynchronously when user confirmation is needed instead of blocking.",
].join("\n");

function rowToTemplate(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    engine: row.engine || "auto",
    defaultModel: row.default_model || "",
    defaultEffort: row.default_effort || "",
    sandboxRoot: row.sandbox_root || "",
    mountBoundaries: safeJsonParse(row.mount_boundaries_json, []),
    policyMd: row.policy_md || "",
    policyAckToken: row.policy_ack_token || "",
    restrictedSandbox: Boolean(row.restricted_sandbox),
    rolePrompt: row.role_prompt || "",
    meta: safeJsonParse(row.meta_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToRoom(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    mode: row.mode || "locked_master",
    masterMemberId: row.master_member_id || "",
    orchestratorOnly: Boolean(row.orchestrator_only),
    chainSoftLimit: Number(row.chain_soft_limit) || 10,
    chainHardLimit: Number(row.chain_hard_limit) || 50,
    status: row.status || "ready",
    activeChainId: row.active_chain_id || "",
    cwd: row.cwd || "",
    meta: safeJsonParse(row.meta_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMember(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    alias: row.alias,
    displayName: row.display_name || row.alias,
    kind: row.kind || "bound_session",
    role: row.role || "worker",
    deviceId: row.device_id || "",
    deviceLabel: row.device_label || "",
    engine: row.engine || "",
    sessionId: row.session_id || "",
    sessionKey: row.session_key || "",
    templateId: row.template_id || "",
    model: row.model || "",
    cwd: row.cwd || "",
    sandboxRoots: safeJsonParse(row.sandbox_roots_json, []),
    policyAckToken: row.policy_ack_token || "",
    policyAcked: Boolean(row.policy_acked),
    restrictedSandbox: Boolean(row.restricted_sandbox),
    status: row.status || "ready",
    currentTaskId: row.current_task_id || "",
    telemetry: safeJsonParse(row.telemetry_json, {}),
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
  };
}

function rowToMessage(row) {
  if (!row) return null;
  return {
    roomId: row.room_id,
    seq: Number(row.seq),
    msgId: row.msg_id,
    parentSeq: Number(row.parent_seq) || 0,
    anchorUri: row.anchor_uri,
    senderKind: row.sender_kind || "human",
    senderId: row.sender_id || "",
    senderAlias: row.sender_alias || "",
    senderDeviceId: row.sender_device_id || "",
    senderEngine: row.sender_engine || "",
    senderSessionKey: row.sender_session_key || "",
    role: row.role || "user",
    kind: row.kind || "chat",
    content: row.content || "",
    summary: row.summary || "",
    mentions: safeJsonParse(row.mentions_json, []),
    chainId: row.chain_id || "",
    chainStep: Number(row.chain_step) || 0,
    taskId: row.task_id || "",
    status: row.status || "ok",
    telemetry: safeJsonParse(row.telemetry_json, {}),
    meta: safeJsonParse(row.meta_json, {}),
    createdAt: row.created_at,
  };
}

function rowToTrigger(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id,
    name: row.name,
    triggerType: row.trigger_type,
    enabled: Boolean(row.enabled),
    builtinKey: row.builtin_key || "",
    config: safeJsonParse(row.config_json, {}),
    action: safeJsonParse(row.action_json, {}),
    lastFiredAt: row.last_fired_at || "",
    fireCount: Number(row.fire_count) || 0,
    lastStatus: row.last_status || "idle",
    lastError: row.last_error || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToChain(row) {
  if (!row) return null;
  return {
    chainId: row.chain_id,
    roomId: row.room_id,
    rootSeq: Number(row.root_seq) || 0,
    stepCount: Number(row.step_count) || 0,
    softLimit: Number(row.soft_limit) || 10,
    hardLimit: Number(row.hard_limit) || 50,
    status: row.status || "active",
    dispatchHashes: safeJsonParse(row.dispatch_hashes_json, []),
    arbiterCount: Number(row.arbiter_count) || 0,
    lastVerdict: row.last_verdict || "",
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToPendingQuestion(row) {
  if (!row) return null;
  return {
    id: row.id,
    roomId: row.room_id || "",
    sessionKey: row.session_key || "",
    callerAgent: row.caller_agent || "",
    engine: row.engine || "",
    deviceId: row.device_id || "",
    title: row.title || "",
    contextSummary: row.context_summary || "",
    options: safeJsonParse(row.options_json, []),
    multiSelect: Boolean(row.multi_select),
    allowFreeText: row.allow_free_text !== 0,
    status: row.status || "pending",
    selectedOptions: safeJsonParse(row.answer_json, []),
    answerText: row.answer_text || "",
    answeredBy: row.answered_by || "",
    answeredAt: row.answered_at || "",
    meta: safeJsonParse(row.meta_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createGroupMeshRepository(db) {
  initGroupMeshTables(db);

  const stmtListTemplates = db.prepare("SELECT * FROM bot_templates ORDER BY updated_at DESC, name ASC");
  const stmtGetTemplate = db.prepare("SELECT * FROM bot_templates WHERE id = ? OR lower(slug) = lower(?) LIMIT 1");
  const stmtDeleteTemplate = db.prepare("DELETE FROM bot_templates WHERE id = ?");

  const stmtListRooms = db.prepare("SELECT * FROM collab_rooms ORDER BY updated_at DESC, id ASC");
  const stmtGetRoom = db.prepare("SELECT * FROM collab_rooms WHERE id = ?");
  const stmtDeleteRoom = db.prepare("DELETE FROM collab_rooms WHERE id = ?");

  const stmtListMembers = db.prepare("SELECT * FROM collab_room_members WHERE room_id = ? ORDER BY joined_at ASC, id ASC");
  const stmtGetMember = db.prepare("SELECT * FROM collab_room_members WHERE id = ?");
  const stmtFindMemberAlias = db.prepare("SELECT * FROM collab_room_members WHERE room_id = ? AND lower(alias) = lower(?) LIMIT 1");
  const stmtDeleteMember = db.prepare("DELETE FROM collab_room_members WHERE id = ?");
  const stmtDeleteRoomMembers = db.prepare("DELETE FROM collab_room_members WHERE room_id = ?");

  const stmtNextSeq = db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM collab_room_messages WHERE room_id = ?");
  const stmtGetMsgSeq = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? AND seq = ?");
  const stmtListMsgsDesc = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? ORDER BY seq DESC LIMIT ?");
  const stmtListMsgsAfter = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?");
  const stmtListMsgsBefore = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
  const stmtListMsgsRange = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC");
  const stmtListMsgsByChain = db.prepare("SELECT * FROM collab_room_messages WHERE room_id = ? AND chain_id = ? ORDER BY seq ASC");
  const stmtDeleteRoomMsgs = db.prepare("DELETE FROM collab_room_messages WHERE room_id = ?");

  const stmtListTriggers = db.prepare("SELECT * FROM collab_triggers WHERE room_id = ? ORDER BY CASE WHEN builtin_key != '' THEN 0 ELSE 1 END ASC, created_at ASC");
  const stmtListAllEnabledScheduleTriggers = db.prepare("SELECT * FROM collab_triggers WHERE enabled = 1 AND trigger_type = 'schedule_probe'");
  const stmtGetTrigger = db.prepare("SELECT * FROM collab_triggers WHERE id = ?");
  const stmtDeleteTrigger = db.prepare("DELETE FROM collab_triggers WHERE id = ?");
  const stmtDeleteRoomTriggers = db.prepare("DELETE FROM collab_triggers WHERE room_id = ?");

  const stmtGetChain = db.prepare("SELECT * FROM collab_chains WHERE chain_id = ?");
  const stmtListActiveChains = db.prepare("SELECT * FROM collab_chains WHERE room_id = ? AND status IN ('active', 'arbitrating') ORDER BY updated_at DESC");
  const stmtDeleteRoomChains = db.prepare("DELETE FROM collab_chains WHERE room_id = ?");
  const stmtDeleteRoomQuestions = db.prepare("DELETE FROM pending_questions WHERE room_id = ?");

  function listTemplates() {
    return stmtListTemplates.all().map(rowToTemplate);
  }

  function getTemplate(idOrSlug) {
    const key = String(idOrSlug || "").trim();
    if (!key) return null;
    return rowToTemplate(stmtGetTemplate.get(key, key));
  }

  function upsertTemplate(input = {}) {
    const now = new Date().toISOString();
    const existing = input.id ? getTemplate(input.id) : null;
    const id = existing?.id || String(input.id || "").trim() || makeId("tpl");
    const name = String(input.name ?? existing?.name ?? "").trim();
    if (!name) throw new Error("Bot template name is required.");
    const rawSlug = String(input.slug ?? existing?.slug ?? name).trim();
    let slug = normalizeRoomAlias(rawSlug, "bot").toLowerCase();
    const collision = db.prepare("SELECT id FROM bot_templates WHERE lower(slug) = lower(?) AND id != ?").get(slug, id);
    if (collision) {
      slug = `${slug}-${id.slice(-4)}`;
    }
    const engine = String(input.engine ?? existing?.engine ?? "auto").trim() || "auto";
    const defaultModel = String(input.defaultModel ?? input.default_model ?? existing?.defaultModel ?? "").trim();
    const defaultEffort = String(input.defaultEffort ?? input.default_effort ?? existing?.defaultEffort ?? "").trim();
    const sandboxRoot = String(input.sandboxRoot ?? input.sandbox_root ?? existing?.sandboxRoot ?? "").trim();
    const mountBoundaries = Array.isArray(input.mountBoundaries ?? input.mount_boundaries)
      ? (input.mountBoundaries ?? input.mount_boundaries).map((x) => String(x || "").trim()).filter(Boolean)
      : existing?.mountBoundaries || [];
    const policyMd = String(input.policyMd ?? input.policy_md ?? existing?.policyMd ?? "").trim();
    const policyAckToken =
      String(input.policyAckToken ?? input.policy_ack_token ?? existing?.policyAckToken ?? "").trim() ||
      (policyMd ? `policy-ack-${randomBytes(4).toString("hex")}` : "");
    const restrictedSandbox =
      input.restrictedSandbox !== undefined
        ? Boolean(input.restrictedSandbox)
        : input.restricted_sandbox !== undefined
        ? Boolean(input.restricted_sandbox)
        : Boolean(existing?.restrictedSandbox);
    const rolePrompt = String(input.rolePrompt ?? input.role_prompt ?? existing?.rolePrompt ?? "").trim();
    const meta = input.meta && typeof input.meta === "object" ? input.meta : existing?.meta || {};

    db.prepare(`
      INSERT INTO bot_templates (
        id, name, slug, engine, default_model, default_effort, sandbox_root,
        mount_boundaries_json, policy_md, policy_ack_token, restricted_sandbox, role_prompt, meta_json, created_at, updated_at
      ) VALUES (
        @id, @name, @slug, @engine, @default_model, @default_effort, @sandbox_root,
        @mount_boundaries_json, @policy_md, @policy_ack_token, @restricted_sandbox, @role_prompt, @meta_json, @created_at, @updated_at
      )
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        slug = excluded.slug,
        engine = excluded.engine,
        default_model = excluded.default_model,
        default_effort = excluded.default_effort,
        sandbox_root = excluded.sandbox_root,
        mount_boundaries_json = excluded.mount_boundaries_json,
        policy_md = excluded.policy_md,
        policy_ack_token = excluded.policy_ack_token,
        restricted_sandbox = excluded.restricted_sandbox,
        role_prompt = excluded.role_prompt,
        meta_json = excluded.meta_json,
        updated_at = excluded.updated_at
    `).run({
      id,
      name,
      slug,
      engine,
      default_model: defaultModel,
      default_effort: defaultEffort,
      sandbox_root: sandboxRoot,
      mount_boundaries_json: JSON.stringify(mountBoundaries),
      policy_md: policyMd,
      policy_ack_token: policyAckToken,
      restricted_sandbox: restrictedSandbox ? 1 : 0,
      role_prompt: rolePrompt,
      meta_json: JSON.stringify(meta),
      created_at: existing?.createdAt || now,
      updated_at: now,
    });
    return getTemplate(id);
  }

  function deleteTemplate(id) {
    const res = stmtDeleteTemplate.run(String(id || "").trim());
    return Number(res?.changes || 0) > 0;
  }

  function listRooms() {
    return stmtListRooms.all().map(rowToRoom);
  }

  function getRoom(roomId) {
    const id = String(roomId || "").trim();
    if (!id) return null;
    return rowToRoom(stmtGetRoom.get(id));
  }

  function createRoom({
    id = "",
    title,
    mode = "locked_master",
    masterMemberId = "",
    orchestratorOnly = false,
    chainSoftLimit = 10,
    chainHardLimit = 50,
    cwd = "",
    meta = {},
  } = {}) {
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) throw new Error("Room title is required.");
    const now = new Date().toISOString();
    const roomId = String(id || "").trim() || makeId("room");
    const safeMode = ROOM_MODES.includes(mode) ? mode : "locked_master";
    const hardLimit = Math.max(2, Math.min(50, Number(chainHardLimit) || 50));
    const softLimit = Math.max(2, Math.min(hardLimit, Number(chainSoftLimit) || 10));

    db.prepare(`
      INSERT INTO collab_rooms (
        id, title, mode, master_member_id, orchestrator_only, chain_soft_limit, chain_hard_limit,
        status, active_chain_id, cwd, meta_json, created_at, updated_at
      ) VALUES (
        @id, @title, @mode, @master_member_id, @orchestrator_only, @chain_soft_limit, @chain_hard_limit,
        @status, @active_chain_id, @cwd, @meta_json, @created_at, @updated_at
      )
    `).run({
      id: roomId,
      title: cleanTitle,
      mode: safeMode,
      master_member_id: String(masterMemberId || "").trim(),
      orchestrator_only: orchestratorOnly ? 1 : 0,
      chain_soft_limit: softLimit,
      chain_hard_limit: hardLimit,
      status: "ready",
      active_chain_id: "",
      cwd: String(cwd || "").trim(),
      meta_json: JSON.stringify(meta && typeof meta === "object" ? meta : {}),
      created_at: now,
      updated_at: now,
    });
    return getRoom(roomId);
  }

  function updateRoom(roomId, patch = {}) {
    const cur = getRoom(roomId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const nextHard = patch.chainHardLimit !== undefined
      ? Math.max(2, Math.min(50, Number(patch.chainHardLimit) || 50))
      : cur.chainHardLimit;
    const nextSoft = patch.chainSoftLimit !== undefined
      ? Math.max(2, Math.min(nextHard, Number(patch.chainSoftLimit) || 10))
      : Math.min(cur.chainSoftLimit, nextHard);
    const nextTitle = patch.title !== undefined ? String(patch.title || "").trim() || cur.title : cur.title;
    const nextMode = patch.mode !== undefined && ROOM_MODES.includes(patch.mode) ? patch.mode : cur.mode;
    const nextMaster = patch.masterMemberId !== undefined ? String(patch.masterMemberId || "").trim() : cur.masterMemberId;
    const nextOrch = patch.orchestratorOnly !== undefined ? Boolean(patch.orchestratorOnly) : cur.orchestratorOnly;
    const nextStatus = patch.status !== undefined ? String(patch.status || "ready").trim() : cur.status;
    const nextChain = patch.activeChainId !== undefined ? String(patch.activeChainId || "").trim() : cur.activeChainId;
    const nextCwd = patch.cwd !== undefined ? String(patch.cwd || "").trim() : cur.cwd;
    const nextMeta = patch.meta && typeof patch.meta === "object" ? { ...cur.meta, ...patch.meta } : cur.meta;

    db.prepare(`
      UPDATE collab_rooms SET
        title = @title,
        mode = @mode,
        master_member_id = @master_member_id,
        orchestrator_only = @orchestrator_only,
        chain_soft_limit = @chain_soft_limit,
        chain_hard_limit = @chain_hard_limit,
        status = @status,
        active_chain_id = @active_chain_id,
        cwd = @cwd,
        meta_json = @meta_json,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: cur.id,
      title: nextTitle,
      mode: nextMode,
      master_member_id: nextMaster,
      orchestrator_only: nextOrch ? 1 : 0,
      chain_soft_limit: nextSoft,
      chain_hard_limit: nextHard,
      status: nextStatus,
      active_chain_id: nextChain,
      cwd: nextCwd,
      meta_json: JSON.stringify(nextMeta),
      updated_at: now,
    });
    return getRoom(cur.id);
  }

  function deleteRoom(roomId) {
    const id = String(roomId || "").trim();
    if (!id) return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      stmtDeleteRoomMembers.run(id);
      stmtDeleteRoomMsgs.run(id);
      stmtDeleteRoomTriggers.run(id);
      stmtDeleteRoomChains.run(id);
      stmtDeleteRoomQuestions.run(id);
      const res = stmtDeleteRoom.run(id);
      db.exec("COMMIT");
      return Number(res?.changes || 0) > 0;
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
  }

  function listMembers(roomId) {
    return stmtListMembers.all(String(roomId || "").trim()).map(rowToMember);
  }

  function getMember(memberId) {
    const id = String(memberId || "").trim();
    if (!id) return null;
    return rowToMember(stmtGetMember.get(id));
  }

  function findMemberByAlias(roomId, alias) {
    const clean = String(alias || "").trim().replace(/^@+/, "");
    if (!clean) return null;
    return rowToMember(stmtFindMemberAlias.get(String(roomId || "").trim(), clean));
  }

  function addMember(input = {}) {
    const roomId = String(input.roomId || "").trim();
    if (!roomId) throw new Error("roomId is required.");
    const now = new Date().toISOString();
    const id = String(input.id || "").trim() || makeId("mbr");
    let alias = normalizeRoomAlias(input.alias || input.displayName || input.engine || "bot", "bot");
    let suffix = 2;
    while (findMemberByAlias(roomId, alias)) {
      alias = `${normalizeRoomAlias(input.alias || input.displayName || input.engine || "bot", "bot")}-${suffix}`;
      suffix += 1;
    }
    const kind = MEMBER_KINDS.includes(input.kind) ? input.kind : "bound_session";
    const role = MEMBER_ROLES.includes(input.role) ? input.role : "worker";
    const engine = String(input.engine || "").trim();
    const sessionId = String(input.sessionId || "").trim();
    const sessionKey = String(input.sessionKey || (engine && sessionId ? `${engine}:${sessionId}` : "")).trim();

    db.prepare(`
      INSERT INTO collab_room_members (
        id, room_id, alias, display_name, kind, role, device_id, device_label,
        engine, session_id, session_key, template_id, model, cwd,
        sandbox_roots_json, policy_ack_token, policy_acked, restricted_sandbox, status, current_task_id, telemetry_json,
        joined_at, updated_at
      ) VALUES (
        @id, @room_id, @alias, @display_name, @kind, @role, @device_id, @device_label,
        @engine, @session_id, @session_key, @template_id, @model, @cwd,
        @sandbox_roots_json, @policy_ack_token, @policy_acked, @restricted_sandbox, @status, @current_task_id, @telemetry_json,
        @joined_at, @updated_at
      )
    `).run({
      id,
      room_id: roomId,
      alias,
      display_name: String(input.displayName || alias).trim(),
      kind,
      role,
      device_id: String(input.deviceId || "").trim(),
      device_label: String(input.deviceLabel || "").trim(),
      engine,
      session_id: sessionId,
      session_key: sessionKey,
      template_id: String(input.templateId || "").trim(),
      model: String(input.model || "").trim(),
      cwd: String(input.cwd || "").trim(),
      sandbox_roots_json: JSON.stringify(Array.isArray(input.sandboxRoots) ? input.sandboxRoots : []),
      policy_ack_token: String(input.policyAckToken || "").trim(),
      policy_acked: input.policyAcked ? 1 : 0,
      restricted_sandbox: input.restrictedSandbox ? 1 : 0,
      status: String(input.status || "ready").trim(),
      current_task_id: String(input.currentTaskId || "").trim(),
      telemetry_json: JSON.stringify(input.telemetry && typeof input.telemetry === "object" ? input.telemetry : {}),
      joined_at: now,
      updated_at: now,
    });
    updateRoom(roomId, {});
    return getMember(id);
  }

  function updateMember(memberId, patch = {}) {
    const cur = getMember(memberId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const nextAlias = patch.alias !== undefined ? normalizeRoomAlias(patch.alias, cur.alias) : cur.alias;
    const nextRole = patch.role !== undefined && MEMBER_ROLES.includes(patch.role) ? patch.role : cur.role;
    const nextEngine = patch.engine !== undefined ? String(patch.engine || "").trim() : cur.engine;
    const nextSid = patch.sessionId !== undefined ? String(patch.sessionId || "").trim() : cur.sessionId;
    const nextSessionKey =
      patch.sessionKey !== undefined
        ? String(patch.sessionKey || "").trim()
        : nextEngine && nextSid
        ? `${nextEngine}:${nextSid}`
        : cur.sessionKey;

    db.prepare(`
      UPDATE collab_room_members SET
        alias = @alias,
        display_name = @display_name,
        role = @role,
        device_id = @device_id,
        device_label = @device_label,
        engine = @engine,
        session_id = @session_id,
        session_key = @session_key,
        model = @model,
        cwd = @cwd,
        sandbox_roots_json = @sandbox_roots_json,
        policy_ack_token = @policy_ack_token,
        policy_acked = @policy_acked,
        restricted_sandbox = @restricted_sandbox,
        status = @status,
        current_task_id = @current_task_id,
        telemetry_json = @telemetry_json,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: cur.id,
      alias: nextAlias,
      display_name: patch.displayName !== undefined ? String(patch.displayName || nextAlias).trim() : cur.displayName,
      role: nextRole,
      device_id: patch.deviceId !== undefined ? String(patch.deviceId || "").trim() : cur.deviceId,
      device_label: patch.deviceLabel !== undefined ? String(patch.deviceLabel || "").trim() : cur.deviceLabel,
      engine: nextEngine,
      session_id: nextSid,
      session_key: nextSessionKey,
      model: patch.model !== undefined ? String(patch.model || "").trim() : cur.model,
      cwd: patch.cwd !== undefined ? String(patch.cwd || "").trim() : cur.cwd,
      sandbox_roots_json: JSON.stringify(Array.isArray(patch.sandboxRoots) ? patch.sandboxRoots : cur.sandboxRoots),
      policy_ack_token: patch.policyAckToken !== undefined ? String(patch.policyAckToken || "").trim() : cur.policyAckToken,
      policy_acked: patch.policyAcked !== undefined ? (patch.policyAcked ? 1 : 0) : cur.policyAcked ? 1 : 0,
      restricted_sandbox:
        patch.restrictedSandbox !== undefined ? (patch.restrictedSandbox ? 1 : 0) : cur.restrictedSandbox ? 1 : 0,
      status: patch.status !== undefined ? String(patch.status || "ready").trim() : cur.status,
      current_task_id: patch.currentTaskId !== undefined ? String(patch.currentTaskId || "").trim() : cur.currentTaskId,
      telemetry_json: JSON.stringify(
        patch.telemetry && typeof patch.telemetry === "object"
          ? { ...cur.telemetry, ...patch.telemetry }
          : cur.telemetry
      ),
      updated_at: now,
    });
    return getMember(cur.id);
  }

  function removeMember(memberId) {
    const cur = getMember(memberId);
    if (!cur) return false;
    const res = stmtDeleteMember.run(cur.id);
    if (Number(res?.changes || 0) > 0) {
      const room = getRoom(cur.roomId);
      if (room && room.masterMemberId === cur.id) {
        const remaining = listMembers(cur.roomId);
        const nextMaster = remaining.find((m) => m.role === "master") || remaining[0] || null;
        if (nextMaster) {
          updateMember(nextMaster.id, { role: "master" });
          updateRoom(cur.roomId, { masterMemberId: nextMaster.id });
        } else {
          updateRoom(cur.roomId, { masterMemberId: "" });
        }
      }
      return true;
    }
    return false;
  }

  function appendMessage(input = {}) {
    const roomId = String(input.roomId || "").trim();
    if (!roomId) throw new Error("roomId is required.");
    const now = new Date().toISOString();
    const msgId = String(input.msgId || "").trim() || makeId("msg");

    let insertedSeq = 1;
    db.exec("BEGIN IMMEDIATE");
    try {
      insertedSeq = Number(stmtNextSeq.get(roomId)?.next_seq || 1);
      const anchorUri = buildRoomAnchorUri(roomId, insertedSeq);
      const content = String(input.content || "");
      const summary = String(input.summary || content.replace(/\s+/g, " ").trim().slice(0, 140));

      db.prepare(`
        INSERT INTO collab_room_messages (
          room_id, seq, msg_id, parent_seq, anchor_uri,
          sender_kind, sender_id, sender_alias, sender_device_id, sender_engine, sender_session_key,
          role, kind, content, summary, mentions_json,
          chain_id, chain_step, task_id, status, telemetry_json, meta_json, created_at
        ) VALUES (
          @room_id, @seq, @msg_id, @parent_seq, @anchor_uri,
          @sender_kind, @sender_id, @sender_alias, @sender_device_id, @sender_engine, @sender_session_key,
          @role, @kind, @content, @summary, @mentions_json,
          @chain_id, @chain_step, @task_id, @status, @telemetry_json, @meta_json, @created_at
        )
      `).run({
        room_id: roomId,
        seq: insertedSeq,
        msg_id: msgId,
        parent_seq: Number(input.parentSeq) || 0,
        anchor_uri: anchorUri,
        sender_kind: String(input.senderKind || "human"),
        sender_id: String(input.senderId || ""),
        sender_alias: String(input.senderAlias || ""),
        sender_device_id: String(input.senderDeviceId || ""),
        sender_engine: String(input.senderEngine || ""),
        sender_session_key: String(input.senderSessionKey || ""),
        role: String(input.role || "user"),
        kind: String(input.kind || "chat"),
        content,
        summary,
        mentions_json: JSON.stringify(Array.isArray(input.mentions) ? input.mentions : []),
        chain_id: String(input.chainId || ""),
        chain_step: Number(input.chainStep) || 0,
        task_id: String(input.taskId || ""),
        status: String(input.status || "ok"),
        telemetry_json: JSON.stringify(input.telemetry && typeof input.telemetry === "object" ? input.telemetry : {}),
        meta_json: JSON.stringify(input.meta && typeof input.meta === "object" ? input.meta : {}),
        created_at: now,
      });

      db.prepare("UPDATE collab_rooms SET updated_at = ? WHERE id = ?").run(now, roomId);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return getMessageBySeq(roomId, insertedSeq);
  }

  function updateMessageBySeq(roomId, seq, patch = {}) {
    const cur = getMessageBySeq(roomId, seq);
    if (!cur) return null;
    const nextContent = patch.content !== undefined ? String(patch.content) : cur.content;
    const nextSummary = patch.summary !== undefined ? String(patch.summary) : cur.summary;
    const nextStatus = patch.status !== undefined ? String(patch.status) : cur.status;
    const nextTelemetry = patch.telemetry && typeof patch.telemetry === "object"
      ? { ...cur.telemetry, ...patch.telemetry }
      : cur.telemetry;
    const nextMeta = patch.meta && typeof patch.meta === "object"
      ? { ...cur.meta, ...patch.meta }
      : cur.meta;
    db.prepare(`
      UPDATE collab_room_messages SET
        content = @content,
        summary = @summary,
        status = @status,
        telemetry_json = @telemetry_json,
        meta_json = @meta_json
      WHERE room_id = @room_id AND seq = @seq
    `).run({
      room_id: cur.roomId,
      seq: cur.seq,
      content: nextContent,
      summary: nextSummary,
      status: nextStatus,
      telemetry_json: JSON.stringify(nextTelemetry),
      meta_json: JSON.stringify(nextMeta),
    });
    return getMessageBySeq(cur.roomId, cur.seq);
  }

  function getMessageBySeq(roomId, seq) {
    const row = stmtGetMsgSeq.get(String(roomId || "").trim(), Number(seq) || 0);
    return rowToMessage(row);
  }

  function listMessages(roomId, { afterSeq = 0, beforeSeq = 0, limit = 80 } = {}) {
    const rid = String(roomId || "").trim();
    const cap = Math.max(1, Math.min(300, Number(limit) || 80));
    if (Number(afterSeq) > 0) {
      return stmtListMsgsAfter.all(rid, Number(afterSeq), cap).map(rowToMessage);
    }
    if (Number(beforeSeq) > 0) {
      return stmtListMsgsBefore.all(rid, Number(beforeSeq), cap).reverse().map(rowToMessage);
    }
    return stmtListMsgsDesc.all(rid, cap).reverse().map(rowToMessage);
  }

  function getMessagesRange(roomId, fromSeq, toSeq) {
    const rid = String(roomId || "").trim();
    const start = Math.max(1, Number(fromSeq) || 1);
    const end = Math.max(start, Number(toSeq) || start);
    return stmtListMsgsRange.all(rid, start, end).map(rowToMessage);
  }

  function listMessagesByChain(roomId, chainId) {
    return stmtListMsgsByChain.all(String(roomId || "").trim(), String(chainId || "").trim()).map(rowToMessage);
  }

  function listTriggers(roomId) {
    return stmtListTriggers.all(String(roomId || "").trim()).map(rowToTrigger);
  }

  function listEnabledScheduleTriggers() {
    return stmtListAllEnabledScheduleTriggers.all().map(rowToTrigger);
  }

  function getTrigger(triggerId) {
    const id = String(triggerId || "").trim();
    if (!id) return null;
    return rowToTrigger(stmtGetTrigger.get(id));
  }

  function createTrigger(input = {}) {
    const roomId = String(input.roomId || "").trim();
    if (!roomId) throw new Error("roomId is required.");
    const name = String(input.name || "").trim();
    if (!name) throw new Error("Trigger name is required.");
    const triggerType = String(input.triggerType || input.trigger_type || "").trim();
    if (!triggerType) throw new Error("triggerType is required.");
    const now = new Date().toISOString();
    const id = String(input.id || "").trim() || makeId("trg");

    db.prepare(`
      INSERT INTO collab_triggers (
        id, room_id, name, trigger_type, enabled, builtin_key,
        config_json, action_json, last_fired_at, fire_count, last_status, last_error, created_at, updated_at
      ) VALUES (
        @id, @room_id, @name, @trigger_type, @enabled, @builtin_key,
        @config_json, @action_json, '', 0, 'idle', '', @created_at, @updated_at
      )
    `).run({
      id,
      room_id: roomId,
      name,
      trigger_type: triggerType,
      enabled: input.enabled === false ? 0 : 1,
      builtin_key: String(input.builtinKey || input.builtin_key || "").trim(),
      config_json: JSON.stringify(input.config && typeof input.config === "object" ? input.config : {}),
      action_json: JSON.stringify(input.action && typeof input.action === "object" ? input.action : {}),
      created_at: now,
      updated_at: now,
    });
    return getTrigger(id);
  }

  function updateTrigger(triggerId, patch = {}) {
    const cur = getTrigger(triggerId);
    if (!cur) return null;
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE collab_triggers SET
        name = @name,
        trigger_type = @trigger_type,
        enabled = @enabled,
        config_json = @config_json,
        action_json = @action_json,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: cur.id,
      name: patch.name !== undefined ? String(patch.name || "").trim() || cur.name : cur.name,
      trigger_type: patch.triggerType !== undefined ? String(patch.triggerType || cur.triggerType).trim() : cur.triggerType,
      enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled ? 1 : 0,
      config_json: JSON.stringify(
        patch.config && typeof patch.config === "object" ? { ...cur.config, ...patch.config } : cur.config
      ),
      action_json: JSON.stringify(
        patch.action && typeof patch.action === "object" ? { ...cur.action, ...patch.action } : cur.action
      ),
      updated_at: now,
    });
    return getTrigger(cur.id);
  }

  function recordTriggerFire(triggerId, { status = "fired", error = "", increment = true } = {}) {
    const cur = getTrigger(triggerId);
    if (!cur) return null;
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE collab_triggers SET
        last_fired_at = CASE WHEN @inc = 1 THEN @now ELSE last_fired_at END,
        fire_count = fire_count + @inc,
        last_status = @status,
        last_error = @error,
        updated_at = @now
      WHERE id = @id
    `).run({
      id: cur.id,
      inc: increment ? 1 : 0,
      now,
      status: String(status || "fired"),
      error: String(error || "").slice(0, 400),
    });
    return getTrigger(cur.id);
  }

  function deleteTrigger(triggerId) {
    const res = stmtDeleteTrigger.run(String(triggerId || "").trim());
    return Number(res?.changes || 0) > 0;
  }

  function createChain({
    chainId = "",
    roomId,
    rootSeq = 0,
    softLimit = 10,
    hardLimit = 50,
  } = {}) {
    const rid = String(roomId || "").trim();
    if (!rid) throw new Error("roomId is required.");
    const now = new Date().toISOString();
    const cid = String(chainId || "").trim() || makeId("chn");
    const safeHard = Math.max(2, Math.min(50, Number(hardLimit) || 50));
    const safeSoft = Math.max(2, Math.min(safeHard, Number(softLimit) || 10));
    db.prepare(`
      INSERT INTO collab_chains (
        chain_id, room_id, root_seq, step_count, soft_limit, hard_limit,
        status, dispatch_hashes_json, arbiter_count, last_verdict, created_at, updated_at
      ) VALUES (
        @chain_id, @room_id, @root_seq, 0, @soft_limit, @hard_limit,
        'active', '[]', 0, '', @created_at, @updated_at
      )
    `).run({
      chain_id: cid,
      room_id: rid,
      root_seq: Number(rootSeq) || 0,
      soft_limit: safeSoft,
      hard_limit: safeHard,
      created_at: now,
      updated_at: now,
    });
    return getChain(cid);
  }

  function getChain(chainId) {
    const cid = String(chainId || "").trim();
    if (!cid) return null;
    return rowToChain(stmtGetChain.get(cid));
  }

  function listActiveChains(roomId) {
    return stmtListActiveChains.all(String(roomId || "").trim()).map(rowToChain);
  }

  function updateChain(chainId, patch = {}) {
    const cur = getChain(chainId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const nextHard = patch.hardLimit !== undefined ? Math.max(2, Math.min(50, Number(patch.hardLimit) || 50)) : cur.hardLimit;
    const nextSoft = patch.softLimit !== undefined
      ? Math.max(2, Math.min(nextHard, Number(patch.softLimit) || cur.softLimit))
      : cur.softLimit;
    db.prepare(`
      UPDATE collab_chains SET
        step_count = @step_count,
        soft_limit = @soft_limit,
        hard_limit = @hard_limit,
        status = @status,
        dispatch_hashes_json = @dispatch_hashes_json,
        arbiter_count = @arbiter_count,
        last_verdict = @last_verdict,
        updated_at = @updated_at
      WHERE chain_id = @chain_id
    `).run({
      chain_id: cur.chainId,
      step_count: patch.stepCount !== undefined ? Math.max(0, Number(patch.stepCount) || 0) : cur.stepCount,
      soft_limit: nextSoft,
      hard_limit: nextHard,
      status: patch.status !== undefined ? String(patch.status) : cur.status,
      dispatch_hashes_json: JSON.stringify(
        Array.isArray(patch.dispatchHashes) ? patch.dispatchHashes.slice(-40) : cur.dispatchHashes
      ),
      arbiter_count: patch.arbiterCount !== undefined ? Math.max(0, Number(patch.arbiterCount) || 0) : cur.arbiterCount,
      last_verdict: patch.lastVerdict !== undefined ? String(patch.lastVerdict || "") : cur.lastVerdict,
      updated_at: now,
    });
    return getChain(cur.chainId);
  }

  function createPendingQuestion(input = {}) {
    const title = String(input.title || input.question || "").trim();
    if (!title) throw new Error("Question title is required.");
    const now = new Date().toISOString();
    const id = String(input.id || "").trim() || makeId("ask");
    const rawOpts = Array.isArray(input.options) ? input.options : [];
    const options = rawOpts
      .map((item) => {
        if (typeof item === "string") return item.trim();
        if (item && typeof item === "object") return String(item.label || item.title || item.value || "").trim();
        return "";
      })
      .filter(Boolean)
      .slice(0, 5);
    db.prepare(`
      INSERT INTO pending_questions (
        id, room_id, session_key, caller_agent, engine, device_id,
        title, context_summary, options_json, multi_select, allow_free_text,
        status, answer_json, answer_text, answered_by, answered_at, meta_json, created_at, updated_at
      ) VALUES (
        @id, @room_id, @session_key, @caller_agent, @engine, @device_id,
        @title, @context_summary, @options_json, @multi_select, @allow_free_text,
        'pending', '[]', '', '', '', @meta_json, @created_at, @updated_at
      )
    `).run({
      id,
      room_id: String(input.roomId || input.room_id || "").trim(),
      session_key: String(input.sessionKey || input.session_key || "").trim(),
      caller_agent: String(input.callerAgent || input.caller_agent || "").trim(),
      engine: String(input.engine || "").trim(),
      device_id: String(input.deviceId || input.device_id || "").trim(),
      title: title.slice(0, 240),
      context_summary: String(input.contextSummary || input.context_summary || "").trim().slice(0, 2000),
      options_json: JSON.stringify(options),
      multi_select: input.multiSelect || input.multi_select ? 1 : 0,
      allow_free_text: input.allowFreeText === false || input.allow_free_text === false ? 0 : 1,
      meta_json: JSON.stringify(input.meta && typeof input.meta === "object" ? input.meta : {}),
      created_at: now,
      updated_at: now,
    });
    return getPendingQuestion(id);
  }

  function getPendingQuestion(id) {
    const qid = String(id || "").trim();
    if (!qid) return null;
    const row = db.prepare("SELECT * FROM pending_questions WHERE id = ?").get(qid);
    return rowToPendingQuestion(row);
  }

  function listPendingQuestions({ status = "", roomId = "", sessionKey = "", limit = 50 } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    const where = [];
    const params = [];
    if (status) {
      where.push("status = ?");
      params.push(String(status).trim());
    }
    if (roomId) {
      where.push("room_id = ?");
      params.push(String(roomId).trim());
    }
    if (sessionKey) {
      where.push("session_key = ?");
      params.push(String(sessionKey).trim());
    }
    const sql =
      "SELECT * FROM pending_questions" +
      (where.length ? " WHERE " + where.join(" AND ") : "") +
      " ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, created_at DESC LIMIT ?";
    params.push(cap);
    return db.prepare(sql).all(...params).map(rowToPendingQuestion);
  }

  function countPendingQuestions({ roomId = "" } = {}) {
    if (roomId) {
      const row = db
        .prepare("SELECT COUNT(*) AS cnt FROM pending_questions WHERE status = 'pending' AND room_id = ?")
        .get(String(roomId).trim());
      return Number(row?.cnt || 0);
    }
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM pending_questions WHERE status = 'pending'").get();
    return Number(row?.cnt || 0);
  }

  function answerPendingQuestion(id, { selectedOptions = [], freeText = "", answeredBy = "user" } = {}) {
    const cur = getPendingQuestion(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const cleanedOpts = (Array.isArray(selectedOptions) ? selectedOptions : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean);
    const cleanedText = String(freeText || "").trim();
    db.prepare(`
      UPDATE pending_questions SET
        status = 'answered',
        answer_json = @answer_json,
        answer_text = @answer_text,
        answered_by = @answered_by,
        answered_at = @answered_at,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: cur.id,
      answer_json: JSON.stringify(cleanedOpts),
      answer_text: cleanedText,
      answered_by: String(answeredBy || "user").trim(),
      answered_at: now,
      updated_at: now,
    });
    return getPendingQuestion(cur.id);
  }

  function dismissPendingQuestion(id, { reason = "" } = {}) {
    const cur = getPendingQuestion(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    const nextMeta = reason ? { ...cur.meta, dismissReason: String(reason).slice(0, 200) } : cur.meta;
    db.prepare(`
      UPDATE pending_questions SET
        status = 'dismissed',
        meta_json = @meta_json,
        updated_at = @updated_at
      WHERE id = @id
    `).run({
      id: cur.id,
      meta_json: JSON.stringify(nextMeta),
      updated_at: now,
    });
    return getPendingQuestion(cur.id);
  }

  function getGlobalPolicy() {
    const row = db.prepare("SELECT value_json, updated_at FROM room_kv_settings WHERE key = 'global_policy'").get();
    if (row) {
      const parsed = safeJsonParse(row.value_json, {});
      return {
        policyMd: typeof parsed.policyMd === "string" && parsed.policyMd.trim() ? parsed.policyMd : DEFAULT_GLOBAL_POLICY_MD,
        policyAckToken: String(parsed.policyAckToken || "").trim() || `policy-ack-${randomBytes(4).toString("hex")}`,
        defaultRestrictedSandbox: Boolean(parsed.defaultRestrictedSandbox),
        updatedAt: row.updated_at || "",
      };
    }
    const fresh = {
      policyMd: DEFAULT_GLOBAL_POLICY_MD,
      policyAckToken: `policy-ack-${randomBytes(4).toString("hex")}`,
      defaultRestrictedSandbox: false,
    };
    const now = new Date().toISOString();
    db.prepare(
      "INSERT OR REPLACE INTO room_kv_settings (key, value_json, updated_at) VALUES ('global_policy', ?, ?)"
    ).run(JSON.stringify(fresh), now);
    return { ...fresh, updatedAt: now };
  }

  function saveGlobalPolicy(patch = {}) {
    const cur = getGlobalPolicy();
    const now = new Date().toISOString();
    const next = {
      policyMd:
        patch.policyMd !== undefined ? String(patch.policyMd || "").trim() || DEFAULT_GLOBAL_POLICY_MD : cur.policyMd,
      policyAckToken:
        patch.policyAckToken !== undefined
          ? String(patch.policyAckToken || "").trim() || cur.policyAckToken
          : patch.rotateToken
          ? `policy-ack-${randomBytes(4).toString("hex")}`
          : cur.policyAckToken,
      defaultRestrictedSandbox:
        patch.defaultRestrictedSandbox !== undefined
          ? Boolean(patch.defaultRestrictedSandbox)
          : cur.defaultRestrictedSandbox,
    };
    db.prepare(
      "INSERT OR REPLACE INTO room_kv_settings (key, value_json, updated_at) VALUES ('global_policy', ?, ?)"
    ).run(JSON.stringify(next), now);
    return { ...next, updatedAt: now };
  }

  return {
    listTemplates,
    getTemplate,
    upsertTemplate,
    deleteTemplate,
    listRooms,
    getRoom,
    createRoom,
    updateRoom,
    deleteRoom,
    listMembers,
    getMember,
    findMemberByAlias,
    addMember,
    updateMember,
    removeMember,
    appendMessage,
    updateMessageBySeq,
    getMessageBySeq,
    listMessages,
    getMessagesRange,
    listMessagesByChain,
    listTriggers,
    listEnabledScheduleTriggers,
    getTrigger,
    createTrigger,
    updateTrigger,
    recordTriggerFire,
    deleteTrigger,
    createChain,
    getChain,
    listActiveChains,
    updateChain,
    createPendingQuestion,
    getPendingQuestion,
    listPendingQuestions,
    countPendingQuestions,
    answerPendingQuestion,
    dismissPendingQuestion,
    getGlobalPolicy,
    saveGlobalPolicy,
  };
}
