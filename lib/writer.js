import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";

// 初始交接快照内容
const INITIAL_HANDOFF = "# 记忆交接快照\n\n（暂无内容，落盘后自动更新）\n";
// 索引文件托管标记，用于区分模块生成内容与用户手写内容
const INDEX_MARKER = "<!-- dsh-context-baton:managed -->";
// 重命名冲突时的重试次数与间隔
const RENAME_RETRIES = 3;
const RENAME_RETRY_DELAY_MS = 50;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 规范化目录路径
export function normalizeDir(dir) {
  return path.resolve(String(dir));
}

// 判断路径是否存在
async function pathExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return false;
    throw err;
  }
}

// 规范化目录互斥锁：前一个 Promise settle 后才执行下一个，reject 不阻塞队列
async function runWithDirLock(lockMap, dir, fn) {
  const key = normalizeDir(dir);
  const previous = lockMap.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  // 无论 previous 成功还是失败，都继续放行下一个任务
  const tail = previous.then(() => gate, () => gate);
  lockMap.set(key, tail);
  await previous.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    // 仅在没有后续排队任务时清理锁条目，避免内存泄漏
    if (lockMap.get(key) === tail) {
      lockMap.delete(key);
    }
  }
}

// 原子写入：同目录临时文件 + rename 覆盖，失败清理临时文件
async function atomicWriteFile(target, content) {
  const dir = path.dirname(target);
  const tmp = `${target}.tmp-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
  let tmpCreated = false;
  try {
    await fs.writeFile(tmp, content, "utf8");
    tmpCreated = true;
    for (let attempt = 0; attempt <= RENAME_RETRIES; attempt += 1) {
      try {
        await fs.rename(tmp, target);
        return;
      } catch (err) {
        const retryable = err && (err.code === "EPERM" || err.code === "EEXIST");
        if (retryable && attempt < RENAME_RETRIES) {
          await sleep(RENAME_RETRY_DELAY_MS);
          continue;
        }
        throw err;
      }
    }
  } finally {
    if (tmpCreated) {
      await fs.unlink(tmp).catch(() => {});
    }
  }
}

// 递归创建记忆目录及其 logs、images 子目录
export async function ensureMemoryStructure(dir) {
  const normalized = normalizeDir(dir);
  const logsDir = path.join(normalized, "logs");
  const imagesDir = path.join(normalized, "images");
  await fs.mkdir(logsDir, { recursive: true });
  await fs.mkdir(imagesDir, { recursive: true });
  return { dir: normalized, logsDir, imagesDir };
}

// 安全创建新的记忆目录，已存在则复用
export async function createMemoryFolder(parentDir, name) {
  const raw = String(name == null ? "" : name).trim();
  if (!raw) {
    throw new Error("记忆目录名称不能为空");
  }
  if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
    throw new Error("记忆目录名称不能包含路径分隔符或上级目录标记(..)，防止目录穿越");
  }
  const base = normalizeDir(parentDir);
  const dir = path.join(base, raw);
  if (path.dirname(dir) !== base) {
    throw new Error("记忆目录名称不合法，防止目录穿越");
  }
  if (await pathExists(dir)) {
    const st = await fs.stat(dir);
    if (!st.isDirectory()) throw new Error(`目标路径已存在但不是目录: ${dir}`);
  }
  const created = !(await pathExists(path.join(dir, "logs")));
  await fs.mkdir(dir, { recursive: true });
  const structure = await ensureMemoryStructure(dir);
  const handoffPath = path.join(structure.dir, "HANDOFF.md");
  if (!(await pathExists(handoffPath))) {
    await atomicWriteFile(handoffPath, INITIAL_HANDOFF);
  }
  return { ...structure, created };
}

// 接入已有目录：检查存在且可写，不覆盖旧内容，仅补齐 logs 与 images
export async function addExistingFolder(dir) {
  const normalized = normalizeDir(dir);
  let stat;
  try {
    stat = await fs.stat(normalized);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      throw new Error(`记忆目录不存在: ${normalized}`);
    }
    throw err;
  }
  if (!stat.isDirectory()) {
    throw new Error(`目标路径不是目录: ${normalized}`);
  }
  try {
    await fs.access(normalized, fs.constants.W_OK);
    const probe = path.join(normalized, `.write-probe-${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
    await fs.writeFile(probe, "", { flag: "wx" });
    await fs.unlink(probe).catch(() => {});
  } catch (err) {
    throw new Error(`记忆目录不可写: ${normalized} (${err && err.code ? err.code : String(err)})`);
  }
  return ensureMemoryStructure(normalized);
}

// 列出可用于续接的快照文件绝对路径
export async function listSnapshots(dir) {
  const normalized = normalizeDir(dir);
  let entries;
  try {
    entries = await fs.readdir(normalized, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return [];
    throw err;
  }
  const files = entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  const result = [];
  if (files.includes("HANDOFF.md")) {
    result.push(path.join(normalized, "HANDOFF.md"));
  }
  const partial = files
    .filter((name) => /^HANDOFF_.*\.md$/.test(name))
    .sort();
  for (const name of partial) {
    result.push(path.join(normalized, name));
  }
  if (files.includes("summary.md")) {
    result.push(path.join(normalized, "summary.md"));
  }
  return result;
}

// 序列化简单 YAML 风格 frontmatter
function serializeFrontmatter(fm) {
  const lines = [];
  for (const [key, value] of Object.entries(fm || {})) {
    if (value === undefined || value === null) continue;
    let rendered;
    if (typeof value === "number" || typeof value === "boolean") {
      rendered = String(value);
    } else {
      const text = String(value);
      if (text.includes(":") || text.includes("\n") || text.includes("\r") || text.includes('"')) {
        const escaped = text
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"')
          .replace(/\r/g, "\\r")
          .replace(/\n/g, "\\n");
        rendered = `"${escaped}"`;
      } else {
        rendered = text;
      }
    }
    lines.push(`${key}: ${rendered}`);
  }
  return lines.join("\n");
}

// 剔除会话短 ID 中的非字母数字字符
function cleanShortId(shortId) {
  return String(shortId == null ? "" : shortId).replace(/[^a-zA-Z0-9]/g, "");
}

// 净化必填会话短 ID
function sanitizeShortId(shortId) {
  const cleaned = cleanShortId(shortId);
  if (!cleaned) {
    throw new Error("会话短 ID 不能为空且必须包含字母或数字");
  }
  return cleaned;
}

// 判断候选真实路径是否位于父目录真实路径内部
function isInsideDir(parentReal, candidateReal) {
  if (process.platform === "win32") {
    const parent = parentReal.toLowerCase();
    const candidate = candidateReal.toLowerCase();
    return candidate === parent || candidate.startsWith(`${parent}${path.sep}`);
  }
  return candidateReal === parentReal || candidateReal.startsWith(`${parentReal}${path.sep}`);
}

// 清理 logs/ 下最旧的 .md 文件，仅保留最新 retentionCount 个
async function pruneLogs(logsDir, retentionCount) {
  const count = Number(retentionCount);
  if (!Number.isInteger(count) || count <= 0) return;
  let entries;
  try {
    entries = await fs.readdir(logsDir, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) return;
    throw err;
  }
  const mdFiles = entries.filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"));
  if (mdFiles.length <= count) return;
  const logsReal = await fs.realpath(logsDir);
  const items = [];
  for (const entry of mdFiles) {
    const full = path.join(logsDir, entry.name);
    try {
      const real = await fs.realpath(full);
      // 只允许删除真实路径位于目标 logs/ 内的 .md 文件
      if (!isInsideDir(logsReal, real)) continue;
      const st = await fs.stat(full);
      items.push({ full, name: entry.name, mtimeMs: st.mtimeMs });
    } catch (err) {
      // 单个文件 stat/realpath 失败则跳过，不影响其他清理
      void err;
    }
  }
  items.sort((a, b) => {
    if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const toDelete = items.slice(0, items.length - count);
  for (const item of toDelete) {
    try {
      await fs.unlink(item.full);
    } catch (err) {
      // 删除失败忽略，不中断流程
      void err;
    }
  }
}

// 生成共享章节段落，精确使用起止标记配对
function buildSharedSection(shortId, iso, fm, content) {
  const startMarker = `<!-- session:${shortId} start -->`;
  const endMarker = `<!-- session:${shortId} end -->`;
  const metaPairs = [`session=${shortId}`, `seq_range=${fm && fm.seq_range != null ? fm.seq_range : ""}`];
  for (const [key, value] of Object.entries(fm || {})) {
    if (key === "seq_range") continue;
    metaPairs.push(`${key}=${value == null ? "" : String(value)}`);
  }
  const metaLine = `<!-- meta: ${iso}, ${metaPairs.join(" ")} -->`;
  const section = [startMarker, metaLine, "", content.trim(), endMarker].join("\n");
  return { startMarker, endMarker, section };
}

// 生成索引内容，区分模块托管部分与用户手写部分
async function buildIndexBody(dir) {
  const snapshots = await listSnapshots(dir);
  const names = [];
  for (const full of snapshots) {
    const name = path.basename(full);
    let note = "";
    if (name === "HANDOFF.md") {
      note = "主快照（单会话或共享）";
    } else if (name === "summary.md") {
      note = "追加式摘要";
    } else if (/^HANDOFF_.*\.md$/.test(name)) {
      const id = name.slice("HANDOFF_".length, -".md".length);
      note = `会话 ${id}`;
    }
    names.push(`- [${name}](${name}) - ${note}`);
  }
  return `${INDEX_MARKER}\n# 记忆快照索引\n\n${names.length ? names.join("\n") : "（暂无快照）"}\n`;
}

// 创建带独立目录互斥锁的写入器实例
export function createWriter() {
  const lockMap = new Map();
  let logCounter = 0;

  const writer = {
    withDirLock(dir, fn) {
      return runWithDirLock(lockMap, dir, fn);
    },

    async writeSnapshot(opts) {
      const options = opts || {};
      if (options.dir == null) throw new Error("writeSnapshot 缺少必填参数 dir");
      if (options.shortId == null) throw new Error("writeSnapshot 缺少必填参数 shortId");
      if (typeof options.content !== "string") throw new Error("writeSnapshot 缺少必填字符串参数 content");

      const shortId = sanitizeShortId(options.shortId);
      const content = options.content;
      const fm = { ...(options.frontmatter || {}) };
      const mode = options.multiSessionMode === "sharedSection" ? "sharedSection" : "separate";
      const bound = Array.isArray(options.boundShortIds) ? options.boundShortIds : [];
      const logContent = typeof options.logContent === "string" ? options.logContent : "";
      const retentionCount = options.retentionCount === undefined ? 30 : options.retentionCount;
      const iso = new Date().toISOString();

      const writtenPath = await runWithDirLock(lockMap, options.dir, async () => {
        const structure = await ensureMemoryStructure(options.dir);
        const dirReal = structure.dir;
        let target;

        if (mode === "sharedSection") {
          target = path.join(dirReal, "HANDOFF.md");
          const { startMarker, endMarker, section } = buildSharedSection(shortId, iso, fm, content);
          let existing = "";
          if (await pathExists(target)) {
            existing = await fs.readFile(target, "utf8");
          }
          let next;
          if (!existing) {
            next = `# 共享记忆交接快照\n\n${section}\n`;
          } else {
            const startIdx = existing.indexOf(startMarker);
            const endIdx = startIdx >= 0 ? existing.indexOf(endMarker, startIdx + startMarker.length) : -1;
            if (startIdx >= 0 && endIdx >= 0) {
              // 仅替换本会话起止标记之间的内容，其他文字保持一字不动
              next = existing.slice(0, startIdx) + section + existing.slice(endIdx + endMarker.length);
            } else {
              const sep = existing.endsWith("\n") ? "\n" : "\n\n";
              next = `${existing}${sep}${section}\n`;
            }
          }
          await atomicWriteFile(target, next);
        } else {
          if (!("session" in fm)) fm.session = shortId;
          const others = bound
            .map((id) => cleanShortId(id))
            .filter((id) => id && id !== shortId);
          target = path.join(dirReal, others.length === 0 ? "HANDOFF.md" : `HANDOFF_${shortId}.md`);
          const body = `---\n${serializeFrontmatter(fm)}\n---\n\n${content.trim()}\n`;
          await atomicWriteFile(target, body);
        }

        if (logContent.trim()) {
          const logName = `${shortId}_${Date.now()}_${String(logCounter += 1).padStart(4, "0")}.md`;
          const logPath = path.join(structure.logsDir, logName);
          const logFm = { timestamp: iso, ...fm };
          const logBody = `---\n${serializeFrontmatter(logFm)}\n---\n\n${logContent.trim()}\n`;
          await atomicWriteFile(logPath, logBody);
        }

        await pruneLogs(structure.logsDir, retentionCount);

        // 手写 INDEX.md 保护：无托管标记且非空时不覆盖
        const indexPath = path.join(dirReal, "INDEX.md");
        let existingIndex = "";
        if (await pathExists(indexPath)) {
          existingIndex = await fs.readFile(indexPath, "utf8");
          if (existingIndex.trim() && !existingIndex.includes(INDEX_MARKER)) {
            return target;
          }
        }
        const body = await buildIndexBody(dirReal);
        let nextIndex = body;
        const markerIdx = existingIndex.indexOf(INDEX_MARKER);
        if (markerIdx >= 0) {
          // 保留托管标记之前的用户内容，仅更新标记下的索引
          nextIndex = `${existingIndex.slice(0, markerIdx + INDEX_MARKER.length)}\n${body.slice(INDEX_MARKER.length).replace(/^\n/, "")}`;
        }
        await atomicWriteFile(indexPath, nextIndex);
        return target;
      });

      return { writtenPath, mode };
    },

    async appendSummary(opts) {
      const options = opts || {};
      if (options.dir == null) throw new Error("appendSummary 缺少必填参数 dir");
      if (typeof options.content !== "string") throw new Error("appendSummary 缺少必填字符串参数 content");

      const shortId = options.shortId == null ? "" : sanitizeShortId(options.shortId);
      const sessionId = options.sessionId == null ? "" : String(options.sessionId);
      const seqFrom = options.seqFrom;
      const seqTo = options.seqTo;
      const iso = new Date().toISOString();
      const retentionCount = options.retentionCount === undefined ? 30 : options.retentionCount;

      const metaLines = [];
      if (sessionId) metaLines.push(`- session_id: \`${sessionId}\``);
      if (shortId) metaLines.push(`- short_id: \`${shortId}\``);
      if (seqFrom !== undefined && seqTo !== undefined) {
        metaLines.push(`- seq_range: \`${seqFrom}-${seqTo}\``);
      }
      if (options.contextWindow !== undefined && options.contextWindow !== null) {
        metaLines.push(`- context_window: \`${options.contextWindow}\``);
      }
      if (options.lastInputTokens !== undefined && options.lastInputTokens !== null) {
        metaLines.push(`- last_input_tokens: \`${options.lastInputTokens}\``);
      }
      const rangeLabel = seqFrom !== undefined && seqTo !== undefined ? `消息 ${seqFrom}-${seqTo}` : "消息";
      const block = [
        "",
        "",
        "---",
        "",
        `## ${iso} · ${rangeLabel}`,
        ...metaLines,
        "",
        options.content.trim(),
        "",
      ].join("\n");

      return runWithDirLock(lockMap, options.dir, async () => {
        const structure = await ensureMemoryStructure(options.dir);
        const summaryPath = path.join(structure.dir, "summary.md");
        let existing = "";
        if (await pathExists(summaryPath)) {
          existing = await fs.readFile(summaryPath, "utf8");
        } else {
          existing = "# 记忆摘要（纯追加模式）\n";
        }
        await atomicWriteFile(summaryPath, `${existing}${block}`);
        await pruneLogs(structure.logsDir, retentionCount);
        return { writtenPath: summaryPath };
      });
    },
  };

  return writer;
}
