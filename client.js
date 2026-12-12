/**
 * dsh-sleep-send — 浏览器端（client bundle）
 *
 * DSH web client 插件协议：
 *   - window.__ModuleLoader__.load({ id, factory }) 由 dsh-client-modules 加载；
 *   - factory 内 `require("react")` 获取 React；
 *   - 导出 `apply(ctx)`（client root context）与 `inject`（必需服务声明）；
 *   - 包级声明 dsh.client.platform: "web"（见 package.json）。
 *
 * 功能：在输入框右侧（conversation.input.right）注册「定时发送」按钮与配置面板，
 * 支持智能时段（12:00–14:00 / 18:00–次日 08:00 最近时间）、自定义日期时间、
 * 多任务、localStorage 持久化与刷新恢复。
 *
 * 主题：「晨光」清新天蓝 —— 天蓝渐变主色 + 雾蓝玻璃面板 + 白色高光。
 */
window.__ModuleLoader__.load({
  id: "dsh-sleep-send",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    let react = require("react");
    const { useState, useEffect, useRef, useLayoutEffect } = react;
    const createElement = react.createElement;

    const MIN_MS = 60 * 1000;
    const LS_KEY = "dsh.sched-send.v1";
    const LS_GRACE = 15 * 60 * 1000; // 恢复时：早于该阈值过期的任务直接丢弃

    // ---- localStorage 助手（带守卫） ----
    function readLS(key) {
      try {
        const raw = typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        return null;
      }
    }
    function writeLS(key, value) {
      try {
        if (typeof localStorage !== "undefined") localStorage.setItem(key, JSON.stringify(value));
      } catch (err) {
        /* 配额 / 隐私模式 */
      }
    }

    // ---- 时间工具 ----
    const pad2 = (n) => String(n).padStart(2, "0");
    const fmtHM = (t) => { const d = new Date(t); return pad2(d.getHours()) + ":" + pad2(d.getMinutes()); };
    // 日期字符串必须补零（YYYY-MM-DD），同时满足原生 <input type=date> 与正则校验
    const toDateStr = (d) => d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate());
    const customAfterMinutes = (mins) => {
      const d = new Date(Date.now() + mins * MIN_MS);
      d.setSeconds(0, 0);
      return { date: toDateStr(d), time: fmtHM(d) };
    };
    const dayKey = (d) => toDateStr(d);
    const DAY_NAMES = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const fmtWhen = (t) => {
      const d = new Date(t);
      const now = new Date();
      const kd = dayKey(d), kt = dayKey(now), ktm = dayKey(new Date(now.getTime() + 86400000));
      const day = kd === kt ? "今天" : kd === ktm ? "明天" : (d.getMonth() + 1) + "月" + d.getDate() + "日 " + DAY_NAMES[d.getDay()];
      return day + " " + fmtHM(t);
    };
    const fmtLeft = (ms) => {
      const s = Math.max(0, Math.ceil(ms / 1000));
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
      if (h > 0) return h + " 小时 " + m + " 分";
      if (m > 0) return m + " 分 " + x + " 秒";
      return x + " 秒";
    };
    // 可用发送时段：12:00–14:00、18:00–次日 08:00（含端点）
    const inWindow = (m) => (m >= 12 * 60 && m <= 14 * 60) || (m >= 18 * 60 || m <= 8 * 60);
    const nextAutoTarget = (now) => {
      const floor = new Date(now + 2 * MIN_MS); // 至少 2 分钟后
      floor.setSeconds(0, 0);
      const m = floor.getHours() * 60 + floor.getMinutes();
      if (inWindow(m)) return floor.getTime();
      const d = new Date(floor);
      if (m < 12 * 60) d.setHours(12, 0, 0, 0);
      else if (m < 18 * 60) d.setHours(18, 0, 0, 0);
      else d.setHours(12, 0, 0, 0);
      return d.getTime();
    };
    const CUSTOM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
    const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
    const nextCustomTarget = (now, dateStr, hhmm) => {
      const parts = String(hhmm).split(":");
      let t;
      if (typeof dateStr === "string" && DATE_RE.test(dateStr)) {
        const ymd = dateStr.split("-").map(Number);
        t = new Date(ymd[0], ymd[1] - 1, ymd[2]);
      } else {
        t = new Date(now);
      }
      t.setHours(Number(parts[0]), Number(parts[1]), 0, 0);
      if (t.getTime() <= now + MIN_MS) t.setDate(t.getDate() + 1);
      return t.getTime();
    };

    /** Required services: slots（布局挂载点）。timer 通过 ctx.get 获取。 */
    const inject = ["slots"];

    /**
     * Client plugin body。
     * @param ctx - client root context。
     */
    function apply(ctx) {
      const slots = ctx.get("slots");
      if (slots === undefined) return;
      // timer：优先使用 cordis timer 服务，缺失时降级到浏览器定时器（bundle 环境可用）
      const timer = ctx.get("timer") || {
        interval(cb, ms) { const id = window.setInterval(cb, ms); return () => window.clearInterval(id); },
        timeout(cb, ms) { const id = window.setTimeout(cb, ms); return () => window.clearTimeout(id); },
      };

      // ---- 共享内存 store（模块生命周期内） ----
      const store = {
        mode: "auto", // 'auto' | 'custom'
        custom: { time: "12:30", date: "" }, // date: 'YYYY-MM-DD' 或 ''（自动 → 今天，已过顺延明天）
        schedules: new Map(), // sessionId -> Array<{ text, target, mode }>
        actions: new Map(), // sessionId -> InputActions
        inputs: new Map(), // sessionId -> 最近一次 InputState 快照
        open: null, // 当前打开弹窗的 sessionId
        openAnchor: null, // 只在 UI 定位时读取实际点击的按钮
        recent: new Map(), // sessionId -> { ok, text, at }
        persisted: {}, // 从 localStorage 恢复、等待各会话认领的任务
        listeners: new Set(),
        notify() { for (const fn of this.listeners) { try { fn(); } catch (err) { /* noop */ } } },
        subscribe(fn) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; },
      };

      // ---- 持久化 ----
      const persist = () => {
        const data = { mode: store.mode, custom: store.custom };
        const sched = {};
        store.schedules.forEach((list, sid) => {
          if (list.length > 0) {
            sched[sid] = list.map((t) => ({
              id: t.id,
              text: t.text,
              target: t.target,
              mode: t.mode,
              // 只存附件元信息；字节在 IndexedDB，按任务 id 对应
              attachments: (t.attachments || []).map((a) => ({ id: a.id, kind: a.kind, name: a.name, size: a.size })),
              held: t.held || "",
              attempts: t.attempts || 0,
            }));
          }
        });
        data.schedules = sched;
        writeLS(LS_KEY, data);
      };
      const saved = readLS(LS_KEY);
      if (saved) {
        if (saved.mode === "auto" || saved.mode === "custom") store.mode = saved.mode;
        if (saved.custom && typeof saved.custom === "object" && typeof saved.custom.time === "string") {
          store.custom = { time: saved.custom.time, date: typeof saved.custom.date === "string" ? saved.custom.date : "" };
        }
        if (saved.schedules && typeof saved.schedules === "object") store.persisted = saved.schedules;
      }

      const listOf = (sid) => store.schedules.get(sid) || [];
      const nextTaskOf = (sid) => {
        // 待处理（held）任务不参与倒计时，等用户决定
        const list = listOf(sid).filter((t) => !t.held);
        if (list.length === 0) return null;
        return list.slice().sort((a, b) => a.target - b.target)[0];
      };
      const heldOf = (sid) => listOf(sid).filter((t) => t.held);
      const genId = () => "s" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const fmtSize = (n) => {
        const size = typeof n === "number" && n > 0 ? n : 0;
        if (size >= 1048576) return (size / 1048576).toFixed(size >= 10485760 ? 0 : 1) + " MB";
        if (size >= 1024) return Math.round(size / 1024) + " KB";
        return size > 0 ? size + " B" : "";
      };

      // ---- 发送 ----
      const markRecent = (sid, ok, text) => {
        store.recent.set(sid, { ok, text, at: Date.now() });
        store.notify();
        timer.timeout(() => {
          const r = store.recent.get(sid);
          if (r && Date.now() - r.at >= 6000) { store.recent.delete(sid); store.notify(); }
        }, 6000);
      };
      // ---- 附件：本页对象到点挂回；跨刷新用 IndexedDB 字节重建 ----
      const ATTACH_WAIT_MS = 60000; // 等附件上传就绪的上限
      const ATTACH_RETRY_MS = 15000; // 会话忙时延后重试的间隔
      const MAX_PERSIST_BYTES = 60 * 1024 * 1024; // 单任务持久化上限，超出只保证本页可发

      const delay = (ms) => new Promise((resolve) => { window.setTimeout(resolve, ms); });

      // conversation 服务：提供浏览器附件对象与草稿重建；旧版本没有时全部降级为「不发送 + 待处理」。
      const conversationOf = () => { try { return ctx.get("conversation") || null; } catch (err) { return null; } };

      const liveAttachment = (id) => {
        const ctl = conversationOf();
        if (!ctl || typeof ctl.resolveDraftAttachments !== "function") return undefined;
        try {
          const one = ctl.resolveDraftAttachments([id]);
          return Array.isArray(one) && one.length === 1 ? one[0] : undefined;
        } catch (err) { return undefined; }
      };

      // 任务被彻底放弃、且附件没回到草稿时，释放浏览器对象（字节已单独保存在 IndexedDB）
      const releaseAttachments = (metas) => {
        const ctl = conversationOf();
        if (!ctl || typeof ctl.releaseDraftAttachment !== "function") return;
        for (const m of metas || []) {
          try { ctl.releaseDraftAttachment(m.id); } catch (err) { /* 已释放 / 不存在：忽略 */ }
        }
      };

      const attachMeta = (id, attachment, fallback) => ({
        id,
        kind: attachment && attachment.kind === "image" ? "image" : "file",
        name: (attachment && attachment.file && attachment.file.name) || (fallback && fallback.name) || "附件",
        size: attachment && attachment.file && typeof attachment.file.size === "number"
          ? attachment.file.size
          : (fallback && typeof fallback.size === "number" ? fallback.size : 0),
      });

      const openBlobDb = () => new Promise((resolve, reject) => {
        if (typeof indexedDB === "undefined") { reject(new Error("no-idb")); return; }
        let req;
        try { req = indexedDB.open("dsh-sched-send-blobs", 1); } catch (err) { reject(err); return; }
        req.onupgradeneeded = () => { try { if (!req.result.objectStoreNames.contains("blobs")) req.result.createObjectStore("blobs"); } catch (err) { /* 已存在 */ } };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error("idb-open"));
      });

      const saveBlobs = async (id, entries) => {
        const db = await openBlobDb();
        try {
          await new Promise((resolve, reject) => {
            const tx = db.transaction("blobs", "readwrite");
            tx.objectStore("blobs").put({ at: Date.now(), entries }, id);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error || new Error("idb-put"));
            tx.onabort = () => reject(tx.error || new Error("idb-abort"));
          });
        } finally { db.close(); }
      };

      const loadBlobs = async (id) => {
        const db = await openBlobDb();
        try {
          return await new Promise((resolve, reject) => {
            const tx = db.transaction("blobs", "readonly");
            const req = tx.objectStore("blobs").get(id);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error || new Error("idb-get"));
          });
        } finally { db.close(); }
      };

      const dropBlobs = async (id) => {
        try {
          const db = await openBlobDb();
          try {
            await new Promise((resolve, reject) => {
              const tx = db.transaction("blobs", "readwrite");
              tx.objectStore("blobs").delete(id);
              tx.oncomplete = () => resolve();
              tx.onerror = () => reject(tx.error || new Error("idb-del"));
            });
          } finally { db.close(); }
        } catch (err) { /* 隐私模式 / 配额：忽略 */ }
      };

      // 清掉不再属于任何任务的字节，避免 IndexedDB 无限增长
      const pruneBlobs = async () => {
        try {
          const keep = new Set();
          store.schedules.forEach((list) => { for (const t of list) if (t && t.id && (t.attachments || []).length > 0) keep.add(t.id); });
          Object.keys(store.persisted || {}).forEach((sid) => {
            for (const t of store.persisted[sid] || []) if (t && t.id && (t.attachments || []).length > 0) keep.add(t.id);
          });
          const db = await openBlobDb();
          let keys = [];
          try {
            keys = await new Promise((resolve, reject) => {
              const tx = db.transaction("blobs", "readonly");
              const req = tx.objectStore("blobs").getAllKeys();
              req.onsuccess = () => resolve(req.result || []);
              req.onerror = () => reject(req.error || new Error("idb-keys"));
            });
          } finally { db.close(); }
          for (const key of keys) if (!keep.has(key)) await dropBlobs(key);
        } catch (err) { /* 忽略 */ }
      };

      // 把 File 字节存起来，供刷新后重建草稿附件
      const saveAttachmentBytes = async (id, attachments) => {
        const entries = [];
        let total = 0;
        for (const a of attachments || []) {
          const file = a && a.file;
          if (!file) return false;
          total += typeof file.size === "number" ? file.size : 0;
          if (total > MAX_PERSIST_BYTES) return false;
          entries.push({ name: file.name || "附件", type: file.type || "", lastModified: file.lastModified || Date.now(), blob: file });
        }
        if (entries.length === 0) return false;
        await saveBlobs(id, entries);
        return true;
      };

      const fileUploadsOf = () => {
        const ctl = conversationOf();
        const uploads = ctl && ctl.fileUploads;
        if (!uploads || typeof uploads.getSnapshot !== "function") return null;
        try { return uploads.getSnapshot(); } catch (err) { return null; }
      };

      // 发送前确认附件都已上传就绪；失败/超时返回原因，绝不静默发纯文字
      const waitUploads = async (metas) => {
        const pending = metas.filter((m) => m.kind !== "image").map((m) => m.id);
        if (pending.length === 0) return { ok: true };
        const deadline = Date.now() + ATTACH_WAIT_MS;
        for (;;) {
          const all = fileUploadsOf();
          if (all) {
            const failed = pending.find((id) => all[id] && all[id].status === "error");
            if (failed) {
              const st = all[failed] || {};
              return { ok: false, reason: "附件上传失败" + (st.message ? "（" + st.message + "）" : "") };
            }
            if (pending.every((id) => all[id] && all[id].status === "ready")) return { ok: true };
          }
          if (Date.now() >= deadline) return { ok: false, reason: "附件上传超过 " + Math.round(ATTACH_WAIT_MS / 1000) + " 秒仍未完成" };
          await delay(200);
        }
      };

      // 刷新后浏览器附件对象已销毁：用本机字节重建草稿附件
      const rebuildAttachments = async (sid, s) => {
        const ctl = conversationOf();
        const create = ctl && typeof ctl.createDrafts === "function" ? ctl.createDrafts.bind(ctl) : null;
        if (!create) return { ok: false, reason: "当前版本无法重建附件，已停止发送（避免丢附件）" };
        const saved = await loadBlobs(s.id).catch(() => null);
        const entries = saved && Array.isArray(saved.entries) ? saved.entries : null;
        if (!entries || entries.length !== s.attachments.length) return { ok: false, reason: "本机未保存附件字节，已停止发送（避免丢附件）" };
        const files = [];
        for (const item of entries) {
          if (!item || !item.blob) return { ok: false, reason: "附件字节缺失，已停止发送（避免丢附件）" };
          files.push(new File([item.blob], item.name || "附件", { type: item.type || "", lastModified: item.lastModified || Date.now() }));
        }
        let created;
        try { created = create(sid, files, false); } catch (err) { return { ok: false, reason: "重建附件失败：" + ((err && err.message) || String(err)) }; }
        return { ok: true, metas: created.map((a, i) => attachMeta(a.id, a, s.attachments[i])) };
      };

      // 确保任务的附件在当前页面可挂回：同页复用对象，刷新后重建
      const prepareAttachments = async (sid, s) => {
        const metas = s.attachments;
        const missing = metas.filter((m) => {
          const live = liveAttachment(m.id);
          if (!live) return true;
          const size = live.file && typeof live.file.size === "number" ? live.file.size : m.size;
          return typeof m.size === "number" && m.size > 0 && size !== m.size;
        });
        let current = metas;
        if (missing.length > 0) {
          const rebuilt = await rebuildAttachments(sid, s);
          if (!rebuilt.ok) return rebuilt;
          current = rebuilt.metas;
          s.attachments = current;
          persist();
          store.notify();
          const objects = current.map((m) => liveAttachment(m.id));
          if (objects.every(Boolean)) { try { await saveAttachmentBytes(s.id, objects); } catch (err) { /* 配额不足：本次仍可发送 */ } }
        }
        const wait = await waitUploads(current);
        if (!wait.ok) return wait;
        return { ok: true, metas: current };
      };

      // 任务无法按原样发送：保留任务并标记待处理，等用户决定，绝不退化成纯文字
      const holdTask = (sid, s, reason) => {
        const held = { ...s, held: reason, attempts: 0 };
        const others = listOf(sid).filter((t) => t.id !== held.id);
        store.schedules.set(sid, [...others, held]);
        persist();
        store.notify();
        markRecent(sid, false, reason);
      };

      // 会话正在发送 / 附件上传中：稍后重试
      const deferTask = (sid, s, reason) => {
        const next = { ...s, target: Date.now() + ATTACH_RETRY_MS, attempts: (s.attempts || 0) + 1, held: "" };
        const others = listOf(sid).filter((t) => t.id !== next.id);
        store.schedules.set(sid, [...others, next]);
        persist();
        store.notify();
        markRecent(sid, false, reason + "，" + Math.round(ATTACH_RETRY_MS / 1000) + " 秒后重试");
      };

      const fire = async (sid, s) => {
        const actions = store.actions.get(sid);
        const snapshot = store.inputs.get(sid);
        if (!actions || typeof actions.submit !== "function" || typeof actions.setDraft !== "function") {
          markRecent(sid, false, "发送通道不可用，定时发送未执行");
          return;
        }
        const atts = Array.isArray(s.attachments) ? s.attachments : [];
        const current = snapshot ? snapshot.draft : "";
        const currentAtts = snapshot && Array.isArray(snapshot.attachmentIds) ? snapshot.attachmentIds : [];
        // 绝不覆盖用户正在输入的内容：草稿或附件已变化则取消本次发送
        if (current !== "" && current !== s.text) { markRecent(sid, false, "输入框内容已变更，本次定时发送已取消"); return; }
        if (currentAtts.length > 0) { markRecent(sid, false, "输入框里已有附件，本次定时发送已取消"); return; }
        if (s.text === "" && atts.length === 0) { markRecent(sid, false, "任务内容为空，已跳过"); return; }
        let metas = atts;
        if (atts.length > 0) {
          const ready = await prepareAttachments(sid, s);
          if (!ready.ok) { holdTask(sid, s, ready.reason); return; }
          metas = ready.metas;
          const added = typeof actions.addAttachments === "function" ? actions.addAttachments(metas.map((m) => m.id)) : false;
          if (!added) {
            if ((s.attempts || 0) < 3) deferTask(sid, s, "会话正在发送，附件暂未挂回");
            else holdTask(sid, s, "会话忙，附件未能挂回，任务已暂存");
            return;
          }
        }
        actions.setDraft(s.text);
        actions.submit();
        dropBlobs(s.id);
        markRecent(sid, true, s.text === "" ? "附件 " + metas.length + " 个" : s.text);
      };
      // 1s 心跳：到期任务逐个发送，并驱动倒计时 UI
      timer.interval(() => {
        const now = Date.now();
        let changed = false;
        store.schedules.forEach((list, sid) => {
          const due = list.filter((s) => !s.held && now >= s.target);
          if (due.length > 0) {
            // 待处理任务留在列表里等用户决定，不参与到期
            store.schedules.set(sid, list.filter((s) => s.held || now < s.target));
            for (const s of due) fire(sid, s);
            changed = true;
          }
        });
        if (changed) persist();
        if (changed || [...store.schedules.values()].some((l) => l.length > 0)) store.notify();
      }, 1000);

      // ---- 图标 ----
      const clockIcon = createElement("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" },
        createElement("circle", { cx: 8, cy: 8, r: 6.25 }),
        createElement("path", { d: "M8 4.6V8l2.3 1.5" }));
      const gearIcon = createElement("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round" },
        createElement("circle", { cx: 8, cy: 8, r: 2.1 }),
        createElement("path", { d: "M8 1.9v1.8M8 12.3v1.8M14.1 8h-1.8M3.7 8H1.9M12.3 3.7l-1.27 1.27M4.97 11.03 3.7 12.3M12.3 12.3l-1.27-1.27M4.97 4.97 3.7 3.7" }));

      // ---- 工具行按钮 + 武装芯片 ----
      // 仅使用 owner props：input.right 槽位提供实时的 { session, input } 快照；
      // standard-kit 的 useInput hook 对动态条目不可用，故不调用。
      function SchedButton(props) {
        const sessionId = props.sessionId;
        // DSH 0.2.0：input.right 不再下发 input 快照，改为提供 useInput hook；
        // props.inputActions 仍存在，可直接使用。
        // useInput 必须无条件调用，缺失时用常量选择器兜底以保持 hook 顺序稳定。
        const useInput = props.useInput;
        const input = typeof useInput === "function"
          ? useInput((s) => s)
          : props.input;
        const inputActions = props.inputActions
          || { submit: props.submit, setDraft: props.setDraft };
        const [, force] = useState(0);
        useEffect(() => {
          if (inputActions && typeof inputActions.submit === "function") {
            store.actions.set(sessionId, inputActions);
          }
          return store.subscribe(() => force((x) => x + 1));
        }, [sessionId]);
        useEffect(() => {
          if (input) store.inputs.set(sessionId, input);
          store.notify();
        }, [sessionId, input]);
        // 认领本会话持久化的任务（仅一次）；近期过期的自动补发
        useEffect(() => {
          const savedList = store.persisted[sessionId];
          if (Array.isArray(savedList) && savedList.length > 0) {
            delete store.persisted[sessionId];
            const now = Date.now();
            const alive = savedList
              .filter((t) => typeof t === "object" && t && typeof t.target === "number" && typeof t.text === "string" && t.target > now - LS_GRACE)
              // 旧版本任务没有 id/attachments，统一补齐，保证前后兼容
              .map((t) => ({
                ...t,
                id: typeof t.id === "string" && t.id !== "" ? t.id : genId(),
                attachments: Array.isArray(t.attachments) ? t.attachments.filter((a) => a && typeof a.id === "string") : [],
                held: typeof t.held === "string" ? t.held : "",
              }));
            const due = alive.filter((t) => !t.held && t.target <= now);
            const future = alive.filter((t) => t.held || t.target > now);
            if (future.length > 0) store.schedules.set(sessionId, future);
            for (const t of due) fire(sessionId, t);
            if (future.length > 0 || due.length > 0) { persist(); store.notify(); }
          }
        }, [sessionId]);

        const draft = input ? input.draft : "";
        const liveAtts = input && Array.isArray(input.attachmentIds) ? input.attachmentIds : [];
        const list = listOf(sessionId);
        const next = nextTaskOf(sessionId);
        const heldList = heldOf(sessionId);
        const attCount = list.reduce((n, t) => n + ((t.attachments || []).length > 0 ? 1 : 0), 0);
        const rec = store.recent.get(sessionId);
        const armed = list.length > 0;
        const canArm = draft.trim() !== "" || liveAtts.length > 0;
        const actionsOk = !!inputActions && typeof inputActions.submit === "function";

        const open = (e) => {
          store.custom = customAfterMinutes(10);
          store.open = sessionId;
          store.openAnchor = e?.currentTarget || null;
          store.notify();
        };
        const cancelAll = (e) => {
          e.stopPropagation();
          for (const t of listOf(sessionId)) {
            if (!t) continue;
            if ((t.attachments || []).length > 0) { dropBlobs(t.id); releaseAttachments(t.attachments); }
          }
          store.schedules.delete(sessionId);
          persist();
          store.notify();
        };

        const children = [];
        children.push(createElement("button", {
          key: "main",
          className: "ssx-pill" + (armed ? " ssx-armed" : "") + (heldList.length > 0 ? " ssx-hold" : "") + (!actionsOk ? " ssx-nosend" : ""),
          disabled: (!canArm && !armed) || !actionsOk,
          onClick: open,
          "aria-haspopup": "dialog",
          "aria-expanded": store.open === sessionId,
          title: !actionsOk
            ? "发送通道不可用，请刷新页面后重试"
            : (armed
              ? ("已设定 " + list.length + " 个定时任务"
                + (attCount > 0 ? " · " + attCount + " 个带附件" : "")
                + (next ? " · 下次 " + fmtWhen(next.target) : "")
                + (heldList.length > 0 ? " · " + heldList.length + " 个待处理" : ""))
              : (canArm ? (liveAtts.length > 0 ? "定时发送（含 " + liveAtts.length + " 个附件）" : "定时发送") : "请先输入消息内容或添加附件")),
        }, [
          armed ? createElement("span", { key: "dot", className: "ssx-dot" }) : clockIcon,
          createElement("span", { key: "l", className: "ssx-pill-label" }, armed ? (next ? fmtHM(next.target) : "待处理") : "定时"),
          armed ? createElement("span", { key: "s", className: "ssx-pill-sub" }, next ? fmtLeft(next.target - Date.now()) : "需处理") : null,
          armed && attCount > 0 ? createElement("span", { key: "a", className: "ssx-att-mark", title: attCount + " 个任务带附件" }, "📎") : null,
          armed && list.length > 1 ? createElement("span", { key: "c", className: "ssx-cnt" }, String(list.length)) : null,
        ]));
        if (armed) {
          children.push(createElement("button", { key: "x", className: "ssx-cancel", title: "取消全部定时任务", onClick: cancelAll }, createElement("span", null, "✕")));
        }
        if (rec) {
          children.push(createElement("div", { key: "r", className: "ssx-recent" + (rec.ok ? " ssx-ok" : " ssx-fail"), title: rec.text },
            rec.ok ? "✓ 已发送" : "✕ 未发送"));
        }
        return createElement("div", { className: "ssx-control" }, children);
      }

      // 估算的是完整面板高度，而不是上一次被限制后的高度；窗口变大时才能恢复。
      function positionPopover(panel, anchor, viewport) {
        const vx = viewport ? viewport.offsetLeft : 0;
        const vy = viewport ? viewport.offsetTop : 0;
        const vw = viewport ? viewport.width : document.documentElement.clientWidth;
        const vh = viewport ? viewport.height : document.documentElement.clientHeight;
        const inset = Math.min(vw, vh) < 420 ? 8 : 14;
        const gap = 8;
        const left = vx + inset, top = vy + inset;
        const right = vx + vw - inset, bottom = vy + vh - inset;
        const availableHeight = Math.max(0, Math.floor(bottom - top));
        const set = (name, value) => {
          const px = value + "px";
          if (panel.style.getPropertyValue(name) !== px) panel.style.setProperty(name, px);
        };
        set("--ssx-width", Math.max(0, Math.min(464, Math.floor(right - left))));
        set("--ssx-max-height", availableHeight);
        const [head, body, foot] = panel.children;
        const height = Math.min(availableHeight, Math.max(panel.offsetHeight,
          head.offsetHeight + body.scrollHeight + foot.offsetHeight + 2));
        const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
        const anchored = rect && rect.width && rect.height && rect.bottom > vy && rect.top < vy + vh && rect.right > vx && rect.left < vx + vw;
        let y = top + (availableHeight - panel.offsetHeight) / 2;
        let placement = "center";
        if (anchored && rect.top - gap - top >= height) {
          y = rect.top - gap - panel.offsetHeight;
          placement = "above";
        } else if (anchored && bottom - gap - rect.bottom >= height) {
          y = rect.bottom + gap;
          placement = "below";
        }
        const x = anchored ? rect.right - panel.offsetWidth : left + (right - left - panel.offsetWidth) / 2;
        set("--ssx-left", Math.max(left, Math.min(x, right - panel.offsetWidth)));
        set("--ssx-top", Math.max(top, Math.min(y, bottom - panel.offsetHeight)));
        panel.dataset.placement = placement;
      }

      // Native dialog enters the browser top layer, escaping transformed and clipped slot ancestors.
      function SchedPopover(props) {
        const sessionId = props.sessionId;
        const [, force] = useState(0);
        const dialogRef = useRef(null);
        const panelRef = useRef(null);
        const opened = sessionId !== undefined && store.open === sessionId;
        useEffect(() => store.subscribe(() => force((x) => x + 1)), [sessionId]);
        useLayoutEffect(() => {
          if (!opened || !dialogRef.current || !panelRef.current) return;
          const dialog = dialogRef.current, panel = panelRef.current;
          const anchor = store.openAnchor;
          const viewport = window.visualViewport;
          dialog.showModal();
          const update = () => positionPopover(panel, anchor, viewport);
          update();
          let frame = 0;
          const queue = () => {
            if (frame) return;
            frame = window.requestAnimationFrame(() => { frame = 0; update(); });
          };
          const observer = new ResizeObserver(queue);
          observer.observe(panel);
          // 观察两列的自然高度，内容变化即使未改变受限外框也能触发重定位。
          for (const child of panel.querySelectorAll(".ssx-pop-head, .ssx-foot, .ssx-pop-controls, .ssx-pop-details")) observer.observe(child);
          if (anchor) {
            observer.observe(anchor);
            if (anchor.parentElement) observer.observe(anchor.parentElement);
          }
          const onScroll = (event) => { if (!(event.target instanceof Node) || !dialog.contains(event.target)) queue(); };
          window.addEventListener("resize", queue);
          window.addEventListener("scroll", onScroll, true);
          viewport?.addEventListener("resize", queue);
          viewport?.addEventListener("scroll", queue);
          return () => {
            observer.disconnect();
            if (frame) window.cancelAnimationFrame(frame);
            window.removeEventListener("resize", queue);
            window.removeEventListener("scroll", onScroll, true);
            viewport?.removeEventListener("resize", queue);
            viewport?.removeEventListener("scroll", queue);
            if (dialog.open) dialog.close();
            if (store.open !== sessionId && store.openAnchor === anchor) store.openAnchor = null;
          };
        }, [opened, sessionId]);
        if (!opened) return null;

        const snapshot = store.inputs.get(sessionId);
        const draft = snapshot ? snapshot.draft : "";
        const liveIds = snapshot && Array.isArray(snapshot.attachmentIds) ? snapshot.attachmentIds : [];
        const previewMetas = liveIds.map((id) => attachMeta(id, liveAttachment(id), null));
        const empty = draft.trim() === "" && previewMetas.length === 0;
        const timeValid = CUSTOM_RE.test(store.custom.time);
        const todayStr = toDateStr(new Date());
        const pickedDate = store.custom.date || todayStr;
        const dateValid = DATE_RE.test(pickedDate) && pickedDate >= todayStr;
        const customValid = timeValid && dateValid;
        const target = store.mode === "auto" ? nextAutoTarget(Date.now()) : (customValid ? nextCustomTarget(Date.now(), store.custom.date, store.custom.time) : nextAutoTarget(Date.now()));
        const presets = ["12:00", "13:00", "18:00", "20:00", "22:00", "08:00"];
        const list = listOf(sessionId);

        const setMode = (m) => { store.mode = m; persist(); store.notify(); };
        const pickPreset = (p) => { store.custom.time = p; persist(); store.notify(); };
        const setTime = (v) => { store.custom.time = v; persist(); store.notify(); };
        const pickDate = (offset) => {
          const d = new Date();
          d.setDate(d.getDate() + offset);
          store.custom.date = toDateStr(d);
          persist();
          store.notify();
        };
        const setDateInput = (v) => { if (v) { store.custom.date = v; persist(); store.notify(); } };
        // 相对时间快捷：切到自定义模式，按当前时刻 + N 分钟填好日期与时间
        const pickRelative = (mins) => {
          store.mode = "custom";
          store.custom = customAfterMinutes(mins);
          persist();
          store.notify();
        };
        const confirm = () => {
          const actions = store.actions.get(sessionId);
          const text = draft.trim();
          if (text === "" && previewMetas.length === 0) return;
          const t = store.mode === "auto" ? nextAutoTarget(Date.now()) : (customValid ? nextCustomTarget(Date.now(), store.custom.date, store.custom.time) : nextAutoTarget(Date.now()));
          // 附件对象在摘下 id 后依然存活，先抓住引用再清草稿
          const objects = previewMetas.map((m) => liveAttachment(m.id));
          const id = genId();
          const task = { id, text, target: t, mode: store.mode, attachments: previewMetas, held: "", attempts: 0 };
          store.schedules.set(sessionId, [...listOf(sessionId), task]);
          persist();
          store.open = null;
          store.notify();
          // 只把附件 id 从草稿里摘掉（不销毁浏览器对象），到点再挂回去
          if (actions && typeof actions.removeAttachment === "function") {
            for (const m of previewMetas) { try { actions.removeAttachment(m.id); } catch (err) { /* 单个失败不拖累其余 */ } }
          }
          // 释放输入框，便于继续输入下一条消息
          if (actions && typeof actions.setDraft === "function") actions.setDraft("");
          // 字节存进 IndexedDB：刷新后仍能重建附件
          if (previewMetas.length > 0) {
            saveAttachmentBytes(id, objects).catch(() => { /* 配额/隐私模式：仅本页可发，刷新后置待处理 */ });
          }
        };
        const close = () => { store.open = null; store.notify(); };
        const takeTask = (idx) => {
          const task = listOf(sessionId)[idx];
          if (!task) return null;
          const next = listOf(sessionId).filter((_, i) => i !== idx);
          if (next.length > 0) store.schedules.set(sessionId, next);
          else store.schedules.delete(sessionId);
          persist();
          return task;
        };
        // 编辑/撤回：文字与仍存活的附件一起放回输入框
        const restoreDraftOf = (task) => {
          const actions = store.actions.get(sessionId);
          if (!actions) return;
          if (typeof actions.setDraft === "function") actions.setDraft(task.text || "");
          const metas = (task.attachments || []).filter((m) => liveAttachment(m.id));
          if (metas.length > 0 && typeof actions.addAttachments === "function") {
            try { actions.addAttachments(metas.map((m) => m.id)); } catch (err) { /* 会话忙：只回填文字 */ }
          }
        };
        const removeTask = (idx, restoreText) => {
          const task = takeTask(idx);
          if (!task) return;
          if ((task.attachments || []).length > 0) {
            dropBlobs(task.id);
            if (!restoreText) releaseAttachments(task.attachments);
          }
          store.notify();
          if (restoreText) restoreDraftOf(task);
        };
        const editTask = (idx) => {
          const task = takeTask(idx);
          if (!task) return;
          restoreDraftOf(task);
          store.notify();
        };
        const sendNow = (idx) => {
          const task = takeTask(idx);
          if (!task) return;
          store.open = null;
          store.notify();
          fire(sessionId, task);
        };
        // 放弃附件、只发文字：仅在用户明确点选时走这条路
        const sendTextOnly = (idx) => {
          const task = takeTask(idx);
          if (!task) return;
          dropBlobs(task.id);
          releaseAttachments(task.attachments);
          store.open = null;
          store.notify();
          fire(sessionId, { ...task, attachments: [], held: "", attempts: 0 });
        };
        const confirmDisabled = empty || (store.mode === "custom" && !customValid);

        const seg = createElement("div", { key: "seg", className: "ssx-seg", role: "group", "aria-label": "定时模式" }, [
          createElement("button", { key: "auto", className: store.mode === "auto" ? "ssx-on" : "", "aria-pressed": store.mode === "auto", onClick: () => setMode("auto") }, "智能时段"),
          createElement("button", { key: "custom", className: store.mode === "custom" ? "ssx-on" : "", "aria-pressed": store.mode === "custom", onClick: () => setMode("custom") }, "自定义时间"),
        ]);

        const modeBody = store.mode === "auto"
          ? createElement("div", { key: "auto", className: "ssx-window" }, [
              createElement("div", { key: "t", className: "ssx-window-title" }, "可用发送时段"),
              createElement("div", { key: "w", className: "ssx-window-range" }, [
                createElement("span", { key: "a", className: "ssx-range" }, createElement("b", null, "12:00"), " – ", createElement("b", null, "14:00")),
                createElement("span", { key: "b", className: "ssx-range" }, createElement("b", null, "18:00"), " – 次日 ", createElement("b", null, "08:00")),
              ]),
              createElement("div", { key: "h", className: "ssx-window-hint" }, "自动选取两个时段内最近的可发送时间"),
            ])
          : createElement("div", { key: "custom", className: "ssx-custom" }, [
              createElement("input", { key: "i", className: "ssx-timeinput", "aria-label": "自定义发送时间", type: "time", value: store.custom.time, onChange: (e) => setTime(e.target.value) }),
              createElement("div", { key: "d", className: "ssx-daterow" }, [
                createElement("button", { key: "d0", className: "ssx-preset" + (pickedDate === todayStr ? " ssx-on" : ""), onClick: () => pickDate(0) }, "今天"),
                createElement("button", { key: "d1", className: "ssx-preset" + (pickedDate === toDateStr(new Date(Date.now() + 86400000)) ? " ssx-on" : ""), onClick: () => pickDate(1) }, "明天"),
                createElement("button", { key: "d2", className: "ssx-preset" + (pickedDate === toDateStr(new Date(Date.now() + 2 * 86400000)) ? " ssx-on" : ""), onClick: () => pickDate(2) }, "后天"),
                createElement("input", { key: "di", className: "ssx-dateinput", "aria-label": "发送日期", type: "date", min: todayStr, value: pickedDate, onChange: (e) => setDateInput(e.target.value) }),
              ]),
              createElement("div", { key: "p", className: "ssx-presets ssx-clock-presets", role: "group", "aria-label": "固定时间快捷项" }, presets.map((p) =>
                createElement("button", { key: p, className: "ssx-preset" + (store.custom.time === p ? " ssx-on" : ""), onClick: () => pickPreset(p) }, p))),
              createElement("div", { key: "r", className: "ssx-presets ssx-relative-presets", role: "group", "aria-label": "相对时间快捷项" }, [
                createElement("span", { key: "cap", className: "ssx-rel-cap" }, "快捷"),
                [10, 30, 60].map((m) =>
                  createElement("button", {
                    key: m,
                    className: "ssx-preset ssx-rel",
                    onClick: () => pickRelative(m),
                  }, m >= 60 ? "1小时后" : m + "分钟后")),
              ]),
            ]);

        const timeBlock = createElement("div", { key: "when", className: "ssx-time" }, [
          createElement("span", { key: "c", className: "ssx-time-cap" }, "发送时间"),
          createElement("span", { key: "b", className: "ssx-time-big" }, fmtWhen(target)),
          createElement("span", { key: "l", className: "ssx-time-left" }, "约 " + fmtLeft(target - Date.now()) + " 后"),
        ]);

        const attChips = previewMetas.length > 0
          ? createElement("div", { key: "a", className: "ssx-atts", tabIndex: 0, role: "region", "aria-label": "附件预览" }, previewMetas.map((m) =>
              createElement("span", { key: m.id, className: "ssx-atts-chip", title: m.name + (m.size > 0 ? " · " + fmtSize(m.size) : "") }, [
                createElement("span", { key: "i", className: "ssx-atts-ico" }, m.kind === "image" ? "🖼" : "📎"),
                createElement("span", { key: "n", className: "ssx-atts-name" }, m.name),
                m.size > 0 ? createElement("span", { key: "s", className: "ssx-atts-size" }, fmtSize(m.size)) : null,
              ])))
          : null;

        const preview = createElement("div", { key: "preview", className: "ssx-preview" }, [
          createElement("span", { key: "c", className: "ssx-preview-cap" }, "消息预览"),
          createElement("div", { key: "t", className: empty ? "ssx-preview-empty" : "ssx-preview-text" }, empty ? "请先输入要发送的消息，或添加附件" : (draft === "" ? "（仅附件）" : draft)),
          attChips,
        ]);

        const taskList = list.length > 0
          ? createElement("div", { key: "tl", className: "ssx-list" }, [
              createElement("div", { key: "h", className: "ssx-list-head" }, "已设定 " + list.length + " 个定时任务"),
              createElement("div", { key: "items", className: "ssx-list-body", tabIndex: 0, role: "region", "aria-label": "定时任务列表" }, list.map((t, i) => ({ t, i })).sort((a, b) => {
                if (!!a.t.held !== !!b.t.held) return a.t.held ? -1 : 1; // 待处理置顶
                return a.t.target - b.t.target;
              }).map((e) => {
                const atts = e.t.attachments || [];
                const label = e.t.text === "" ? "（仅附件）" : e.t.text;
                return createElement("div", { key: e.t.id, className: "ssx-item" + (e.t.held ? " ssx-item-held" : "") }, [
                  createElement("div", { key: "info", className: "ssx-item-info" }, [
                    createElement("span", { key: "tm", className: "ssx-item-time" }, e.t.held ? "待处理" : fmtWhen(e.t.target)),
                    createElement("span", { key: "tx", className: "ssx-item-text", title: e.t.held ? e.t.held : (e.t.text || atts.map((a) => a.name).join("、")) }, label),
                    atts.length > 0 ? createElement("span", { key: "at", className: "ssx-item-atts", title: atts.map((a) => a.name).join("、") }, "📎" + atts.length) : null,
                  ]),
                  createElement("div", { key: "btns", className: "ssx-item-btns" }, e.t.held ? [
                    createElement("button", { key: "retry", className: "ssx-item-send", title: "重新尝试发送（含附件）", onClick: () => sendNow(e.i) }, "重试"),
                    createElement("button", { key: "txt", className: "ssx-item-plain", title: "放弃附件，只发送文字", onClick: () => sendTextOnly(e.i) }, "只发文字"),
                    createElement("button", { key: "del", className: "ssx-item-del", "aria-label": "删除此任务", title: "删除此任务", onClick: () => removeTask(e.i, false) }, "✕"),
                  ] : [
                    createElement("button", { key: "send", className: "ssx-item-send", title: "立即发送（含附件）", onClick: () => sendNow(e.i) }, "发送"),
                    createElement("button", { key: "edit", className: "ssx-item-edit", title: "编辑（文字与附件回到输入框）", onClick: () => editTask(e.i) }, "编辑"),
                    createElement("button", { key: "del", className: "ssx-item-del", "aria-label": "删除此任务", title: "删除此任务", onClick: () => removeTask(e.i, false) }, "✕"),
                  ]),
                ]);
              })),
            ])
          : null;

        const foot = createElement("div", { key: "foot", className: "ssx-foot" }, [
          createElement("span", { key: "h", className: "ssx-hint" }, "确认后输入框（含附件）将清空；发送前若修改了草稿，该任务会自动取消"),
          createElement("button", { key: "c", className: "ssx-confirm", disabled: confirmDisabled, onClick: confirm }, (previewMetas.length > 0 ? "加入 · 📎" + previewMetas.length + " · " + fmtHM(target) : "加入 · " + fmtHM(target) + " 发送")),
        ]);

        return createElement("dialog", {
          ref: dialogRef, className: "ssx-pop-wrap", "aria-label": "定时发送",
          onCancel: (e) => { e.preventDefault(); close(); },
        }, [
          createElement("div", { key: "bk", className: "ssx-pop-backdrop", onClick: close, "aria-hidden": "true" }),
          createElement("div", { key: "panel", ref: panelRef, className: "ssx-pop" }, [
            createElement("div", { key: "head", className: "ssx-pop-head" }, [
              createElement("span", { key: "t", className: "ssx-pop-title" }, "定时发送"),
              createElement("button", { key: "c", className: "ssx-pop-close", "aria-label": "关闭", onClick: close }, "✕"),
            ]),
            createElement("div", { key: "body", className: "ssx-pop-body" }, [
              createElement("div", { key: "controls", className: "ssx-pop-controls" }, [seg, modeBody]),
              createElement("div", { key: "details", className: "ssx-pop-details" }, [timeBlock, preview, taskList]),
            ]),
            foot,
          ]),
        ]);
      }

      // ---- 样式（「晨光」清新天蓝主题；含 :focus-visible / prefers-reduced-motion） ----
      const css = ":root{--ssx-sky-50:#f0f9ff;--ssx-sky-100:#e0f2fe;--ssx-sky-200:#bae6fd;--ssx-sky-300:#7dd3fc;--ssx-sky-400:#38bdf8;--ssx-sky-500:#0ea5e9;--ssx-sky-600:#0284c7;--ssx-sky-700:#0369a1;--ssx-sky-800:#075985;--ssx-sky-900:#0c4a6e;--ssx-ink:#155e75;--ssx-muted:#5b86a3;--ssx-panel:#f3faff;--ssx-glow:0 16px 44px rgba(14,165,233,.2),0 4px 14px rgba(14,165,233,.12);--ssx-ring:0 0 0 3px rgba(56,189,248,.25)}.ssx-control{display:flex;align-items:center;gap:6px}.ssx-pill{display:inline-flex;flex:none;align-items:center;gap:6px;height:28px;padding:0 11px;border-radius:999px;border:1px solid rgba(125,211,252,.55);background:rgba(255,255,255,.82);color:var(--ssx-sky-700);font-size:12px;cursor:pointer;user-select:none;backdrop-filter:blur(8px);box-shadow:0 2px 10px rgba(14,165,233,.14);transition:transform .12s ease,box-shadow .15s ease,background .15s ease,border-color .15s ease;white-space:nowrap}.ssx-pill:hover:not(:disabled){background:#fff;color:var(--ssx-sky-800);border-color:var(--ssx-sky-300);box-shadow:0 4px 14px rgba(14,165,233,.22);transform:translateY(-1px)}.ssx-pill:active:not(:disabled){transform:translateY(0) scale(.97)}.ssx-pill:disabled{opacity:.45;cursor:not-allowed;box-shadow:none}.ssx-pill svg{flex:none}.ssx-pill-label{font-family:ui-monospace,\"SF Mono\",\"Cascadia Mono\",Consolas,\"PingFang SC\",sans-serif;font-weight:600;letter-spacing:.03em}.ssx-pill-sub{font-size:11px;color:var(--ssx-sky-500);font-weight:500}.ssx-armed{background:linear-gradient(135deg,var(--ssx-sky-400),var(--ssx-sky-500));border-color:transparent;color:#fff;box-shadow:0 4px 16px rgba(14,165,233,.4)}.ssx-armed:hover:not(:disabled){background:linear-gradient(135deg,var(--ssx-sky-500),var(--ssx-sky-600));color:#fff;box-shadow:0 6px 20px rgba(14,165,233,.5)}.ssx-armed .ssx-pill-sub{color:#e0f2fe}.ssx-nosend{border-color:rgba(251,113,133,.55);color:#e11d48;background:rgba(255,255,255,.82)}.ssx-cnt{flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:15px;height:14px;padding:0 4px;border-radius:999px;background:rgba(255,255,255,.3);color:#fff;font-size:10px;font-weight:700;line-height:1}.ssx-dot{position:relative;flex:none;width:6px;height:6px;border-radius:50%;background:#fff}.ssx-dot::after{content:\"\";position:absolute;inset:-4px;border-radius:50%;background:#fff;opacity:.55;animation:ssx-pulse 1.5s ease-in-out infinite}@keyframes ssx-pulse{0%,100%{transform:scale(.6);opacity:.7}50%{transform:scale(1.25);opacity:0}}.ssx-cfg{display:inline-flex;flex:none;align-items:center;justify-content:center;width:26px;height:26px;border:none;border-radius:999px;background:rgba(255,255,255,.75);color:var(--ssx-sky-600);cursor:pointer;box-shadow:0 2px 8px rgba(14,165,233,.14);transition:background .15s ease,color .15s ease,transform .12s ease}.ssx-cfg:hover:not(:disabled){background:#fff;color:var(--ssx-sky-700);transform:translateY(-1px)}.ssx-cfg:active:not(:disabled){transform:scale(.94)}.ssx-cfg:disabled{opacity:.45;cursor:not-allowed}.ssx-cancel{display:inline-flex;flex:none;align-items:center;justify-content:center;width:24px;height:24px;border:none;border-radius:999px;background:rgba(255,255,255,.75);color:#fb7185;font-size:11px;cursor:pointer;box-shadow:0 2px 8px rgba(14,165,233,.12);transition:background .15s ease,transform .12s ease}.ssx-cancel:hover{background:#fff1f2;transform:translateY(-1px)}.ssx-cancel:active{transform:scale(.94)}.ssx-recent{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:999px;background:rgba(255,255,255,.8);font-size:11px;font-weight:600;box-shadow:0 2px 8px rgba(14,165,233,.1);animation:ssx-in .25s ease}.ssx-ok{color:#059669}.ssx-fail{color:#e11d48}@keyframes ssx-in{from{opacity:0;transform:translateY(6px) scale(.98)}to{opacity:1;transform:none}}.ssx-pill:focus-visible,.ssx-cfg:focus-visible,.ssx-cancel:focus-visible{outline:2px solid var(--ssx-sky-400);outline-offset:2px}@media (prefers-reduced-motion:reduce){.ssx-recent,.ssx-dot::after{animation:none}.ssx-pill,.ssx-cfg,.ssx-cancel{transition:none}}";
      const popoverCss = `
        .ssx-pop-wrap {
          position: fixed; inset: 0; width: 100%; height: 100%; max-width: none; max-height: none;
          box-sizing: border-box; margin: 0; padding: 0; border: 0; overflow: hidden; background: transparent;
          color: var(--ssx-ink); color-scheme: light; pointer-events: auto;
        }
        .ssx-pop-wrap::backdrop { background: rgba(25,61,83,.07); }
        .ssx-pop-backdrop { position: absolute; inset: 0; }
        .ssx-pop {
          --ssx-line: #cde5f3;
          --ssx-mono: ui-monospace, "SF Mono", "Cascadia Mono", Consolas, monospace;
          position: absolute; top: var(--ssx-top, 14px); left: var(--ssx-left, 14px);
          box-sizing: border-box; width: var(--ssx-width, 464px); max-height: var(--ssx-max-height, calc(100dvh - 28px));
          min-height: min(320px, var(--ssx-max-height, calc(100dvh - 28px)));
          display: flex; flex-direction: column; overflow: hidden; container-type: inline-size;
          border-radius: 18px; border: 1px solid #fff; box-shadow: var(--ssx-glow);
          background: linear-gradient(150deg,#fafdff 10%,#eef8ff 60%,#d9f0fd);
          font: 13px/1.4 system-ui,"Microsoft YaHei",sans-serif; letter-spacing: normal; text-align: start;
        }
        .ssx-pop *, .ssx-pop *::before, .ssx-pop *::after { box-sizing: border-box; }
        .ssx-pop button, .ssx-pop input { font: inherit; }
        .ssx-pop button { cursor: pointer; }
        .ssx-pop :is(button,input,[tabindex]):focus-visible { outline: 2px solid #0284c7; outline-offset: 1px; }
        .ssx-pop-head, .ssx-foot {
          flex: none; display: flex; align-items: center; justify-content: space-between; gap: 10px;
          padding: 9px 14px;
        }
        .ssx-pop-head { border-bottom: 1px solid var(--ssx-line); }
        .ssx-pop-title { font-size: 15px; font-weight: 700; color: var(--ssx-sky-800); }
        .ssx-pop .ssx-pop-close {
          flex: none; width: 26px; height: 26px; display: grid; place-items: center; padding: 0;
          border: 1px solid transparent; border-radius: 50%; background: #fff; color: var(--ssx-sky-700);
        }
        .ssx-pop .ssx-pop-close:hover { border-color: var(--ssx-line); }
        .ssx-pop-body {
          flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr);
          align-items: start; gap: 12px; overflow: auto; overscroll-behavior: contain; padding: 12px 14px;
          scrollbar-width: thin;
        }
        .ssx-pop-controls, .ssx-pop-details { min-width: 0; display: grid; gap: 9px; }
        .ssx-seg {
          display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 3px; padding: 3px;
          border: 1px solid var(--ssx-line); border-radius: 10px; background: var(--ssx-sky-100);
        }
        .ssx-seg button {
          min-height: 29px; padding: 2px 4px; border: 0; border-radius: 7px;
          background: transparent; color: var(--ssx-sky-800); font-size: 12px; white-space: nowrap;
        }
        .ssx-seg .ssx-on { background: #fff; font-weight: 700; box-shadow: 0 2px 5px rgba(14,165,233,.16); }
        .ssx-window, .ssx-time, .ssx-preview, .ssx-list {
          min-width: 0; border: 1px solid var(--ssx-line); border-radius: 10px; background: rgba(255,255,255,.74);
          padding: 8px 9px;
        }
        .ssx-window-title, .ssx-time-cap, .ssx-preview-cap, .ssx-list-head { color: var(--ssx-sky-800); font-size: 11px; font-weight: 650; }
        .ssx-window-range { display: grid; gap: 2px; margin: 5px 0; }
        .ssx-range { color: var(--ssx-sky-800); font-size: 12px; }
        .ssx-range b { font-family: var(--ssx-mono); }
        .ssx-window-hint, .ssx-time-left { font-size: 11px; color: #466982; }
        .ssx-custom { display: grid; min-width: 0; gap: 6px; }
        .ssx-pop .ssx-timeinput, .ssx-pop .ssx-dateinput {
          width: 100%; min-width: 0; min-height: 29px; padding: 1px 7px;
          font-family: var(--ssx-mono); border: 1px solid var(--ssx-line); border-radius: 8px;
          background: white; color: var(--ssx-sky-900);
        }
        .ssx-pop .ssx-timeinput { height: 32px; font-size: 14px; }
        .ssx-pop .ssx-dateinput { grid-column: 1 / -1; font-size: 12px; }
        .ssx-presets, .ssx-daterow { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 4px; }
        .ssx-pop .ssx-preset {
          min-height: 24px; min-width: 0; padding: 2px; border: 1px solid var(--ssx-line); border-radius: 7px;
          background: #fff; color: var(--ssx-sky-800); font-size: 11px; white-space: nowrap;
        }
        .ssx-preset:hover, .ssx-seg button:hover { color: var(--ssx-sky-900); background-color: var(--ssx-sky-50); }
        .ssx-pop .ssx-preset.ssx-on { border-color: var(--ssx-sky-600); background: var(--ssx-sky-700); color: #fff; font-weight: 650; }
        .ssx-clock-presets .ssx-preset { font-family: var(--ssx-mono); }
        .ssx-rel-cap { grid-column: 1 / -1; color: #466982; font-size: 11px; }
        .ssx-time { display: grid; gap: 2px; }
        .ssx-time-cap { white-space: nowrap; }
        .ssx-time-big {
          display: block; color: var(--ssx-sky-700); font-family: var(--ssx-mono);
          font-size: clamp(18px, 4.9cqw, 22px); line-height: 1.22; font-weight: 700; overflow-wrap: anywhere;
        }
        .ssx-preview-text, .ssx-preview-empty { margin-top: 4px; color: #375d75; }
        .ssx-preview-text {
          display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
          overflow-wrap: anywhere; white-space: pre-wrap;
        }
        .ssx-pop .ssx-atts { min-width: 0; max-height: 57px; overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
        .ssx-list-head { margin-bottom: 4px; }
        .ssx-list-body {
          min-width: 0; max-height: 100px; display: grid; gap: 4px; overflow: auto;
          overscroll-behavior: contain; scrollbar-width: thin;
        }
        .ssx-item {
          display: grid; min-width: 0; gap: 3px; padding: 4px 6px; color: var(--ssx-sky-800);
          border: 1px solid var(--ssx-line); border-radius: 8px; background: #fff;
        }
        .ssx-item-info { display: grid; grid-template-columns: auto minmax(0,1fr) auto; align-items: center; column-gap: 4px; }
        .ssx-item-time { min-width: 0; color: var(--ssx-sky-700); font: 650 11px/1.3 var(--ssx-mono); white-space: nowrap; }
        .ssx-item-text { min-width: 0; color: #466982; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ssx-item-btns { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 3px; }
        .ssx-pop .ssx-item-btns button {
          min-height: 21px; border: 0; padding: 1px 6px; border-radius: 5px; font-size: 11px; font-weight: 650; white-space: nowrap;
        }
        .ssx-item-send, .ssx-item-edit { background: var(--ssx-sky-100); color: var(--ssx-sky-800); }
        .ssx-item-send:hover, .ssx-item-edit:hover { background: var(--ssx-sky-200); }
        .ssx-item-del { background: transparent; color: #a51e47; }
        .ssx-item-del:hover { background: #ffe4e6; }
        .ssx-foot { border-top: 1px solid var(--ssx-line); background: #f7fcff; }
        .ssx-hint { min-width: 0; color: #466982; font-size: 11px; line-height: 1.35; overflow-wrap: anywhere; }
        .ssx-pop .ssx-confirm {
          flex: none; min-height: 32px; padding: 0 12px; border: 0; border-radius: 9px;
          background: linear-gradient(130deg,#0479b8,var(--ssx-sky-700)); color: #fff; font-size: 12px;
          font-weight: 700; white-space: nowrap; box-shadow: 0 3px 8px rgba(14,116,172,.2);
        }
        .ssx-pop .ssx-confirm:hover:not(:disabled) { background: var(--ssx-sky-800); }
        .ssx-pop .ssx-confirm:disabled { opacity: .55; cursor: not-allowed; box-shadow: none; }
        @container (max-width: 400px) {
          .ssx-pop-body { grid-template-columns: minmax(0, 1fr); align-content: start; }
          .ssx-pop .ssx-dateinput { grid-column: auto; }
          .ssx-daterow { grid-template-columns: repeat(3,minmax(0,1fr)) minmax(0,2.45fr); }
        }
        @container (max-width: 286px) {
          .ssx-pop-head, .ssx-pop-body, .ssx-foot { padding-inline: 9px; }
          .ssx-pop .ssx-dateinput { grid-column: 1 / -1; }
          .ssx-daterow { grid-template-columns: repeat(3,minmax(0,1fr)); }
          .ssx-foot { flex-direction: column; align-items: stretch; gap: 5px; }
        }
      `;
      // 附件相关样式单独追加，不改动上面的主题行
      const cssExtra = [
        ".ssx-hold{box-shadow:0 0 0 2px rgba(244,114,182,.35),0 4px 16px rgba(14,165,233,.32)}",
        ".ssx-att-mark{flex:none;font-size:11px;line-height:1;opacity:.92}",
        ".ssx-atts{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}",
        ".ssx-atts-chip{display:inline-flex;align-items:center;gap:5px;max-width:100%;flex:0 1 auto;padding:3px 8px;border-radius:8px;border:1px solid rgba(125,211,252,.6);background:rgba(255,255,255,.78);color:var(--ssx-sky-700);font-size:11px;line-height:1.4}",
        ".ssx-atts-ico{flex:none}",
        ".ssx-atts-name{flex:0 1 auto;min-width:0;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
        ".ssx-atts-size{flex:none;color:var(--ssx-muted);font-family:ui-monospace,Consolas,monospace}",
        ".ssx-item-atts{flex:none;font-size:11px;color:var(--ssx-sky-600)}",
        ".ssx-item-held{border-color:rgba(244,114,182,.5);background:rgba(253,242,248,.92)}",
        ".ssx-item-plain{background:#fff1f2;color:#a51e47}",
        ".ssx-item-plain:hover{background:#ffe4e6}",
      ].join("");
      const styleEl = document.createElement("style");
      styleEl.id = "dsh-sleep-send-styles";
      styleEl.textContent = css + popoverCss + cssExtra;
      document.head.appendChild(styleEl);

      // 清掉不再被任何任务引用的附件字节（尽力而为：隐私模式/无 IndexedDB 时静默跳过）
      pruneBlobs().catch(() => {});

      slots.inject("conversation.input.right", () => slots.register(
        {
          name: "conversation.input.right",
          id: "sched-send",
          order: 50,
          label: () => "定时发送",
        },
        SchedButton,
      ));
      slots.inject("conversation.input.overlay", () => slots.register(
        { name: "conversation.input.overlay", id: "sched-send-pop", order: 3, label: () => "定时发送配置" },
        SchedPopover,
      ));
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
