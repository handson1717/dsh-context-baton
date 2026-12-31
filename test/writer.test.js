import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  addExistingFolder,
  createMemoryFolder,
  createWriter,
  ensureMemoryStructure,
  listSnapshots,
  normalizeDir,
} from "../lib/writer.js";

// Windows 下文件句柄可能短暂占用，清理失败最多重试 3 次且不直接抛错
async function cleanupDir(dir) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fs.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      void err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function makeTempRoot(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "dsh-writer-test-"));
  t.after(async () => {
    await cleanupDir(root);
  });
  return root;
}

async function readText(file) {
  return fs.readFile(file, "utf8");
}

test("createMemoryFolder 正常创建、复用与目录穿越防护", async (t) => {
  const root = await makeTempRoot(t);
  const folder = await createMemoryFolder(root, "  记忆A  ");
  assert.equal(folder.dir, path.join(root, "记忆A"));
  assert.equal(folder.logsDir, path.join(folder.dir, "logs"));
  assert.equal(folder.imagesDir, path.join(folder.dir, "images"));
  assert.equal(folder.created, true);
  assert.equal(await readText(path.join(folder.dir, "HANDOFF.md")), "# 记忆交接快照\n\n（暂无内容，落盘后自动更新）\n");

  await fs.writeFile(path.join(folder.dir, "HANDOFF.md"), "用户已有内容\n", "utf8");
  const again = await createMemoryFolder(root, "记忆A");
  assert.equal(again.created, false);
  assert.equal(again.dir, folder.dir);
  assert.equal(await readText(path.join(folder.dir, "HANDOFF.md")), "用户已有内容\n");

  for (const badName of ["..", "a/b", "a\\b", "../escape", "  ", ""]) {
    await assert.rejects(() => createMemoryFolder(root, badName), /目录|名称/);
  }
  const entries = await fs.readdir(root);
  assert.deepEqual(entries.sort(), ["记忆A"]);
});

test("ensureMemoryStructure / addExistingFolder / listSnapshots 基础行为", async (t) => {
  const root = await makeTempRoot(t);
  const dir = path.join(root, "已有记忆");
  await assert.rejects(() => addExistingFolder(dir), /不存在/);

  const created = await ensureMemoryStructure(dir);
  assert.equal(created.dir, normalizeDir(dir));
  assert.deepEqual(await listSnapshots(dir), []);

  const added = await addExistingFolder(dir);
  assert.equal(added.dir, normalizeDir(dir));
  assert.deepEqual(await listSnapshots(path.join(root, "不存在的目录")), []);

  await fs.writeFile(path.join(dir, "HANDOFF_bbb.md"), "B", "utf8");
  await fs.writeFile(path.join(dir, "HANDOFF_aaa.md"), "A", "utf8");
  await fs.writeFile(path.join(dir, "HANDOFF.md"), "主", "utf8");
  await fs.writeFile(path.join(dir, "summary.md"), "摘要", "utf8");
  await fs.writeFile(path.join(dir, "notes.txt"), "忽略", "utf8");

  assert.deepEqual(await listSnapshots(dir), [
    path.join(dir, "HANDOFF.md"),
    path.join(dir, "HANDOFF_aaa.md"),
    path.join(dir, "HANDOFF_bbb.md"),
    path.join(dir, "summary.md"),
  ]);
});

test("writeSnapshot separate 模式：单会话与多会话各自独立", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "separate");

  const first = await writer.writeSnapshot({
    dir,
    shortId: "abc123",
    content: "单会话内容",
    frontmatter: { seq_range: "1-5", title: "带:冒号\n换行" },
  });
  assert.equal(first.mode, "separate");
  assert.equal(first.writtenPath, path.join(normalizeDir(dir), "HANDOFF.md"));
  const single = await readText(first.writtenPath);
  assert.match(single, /session: abc123/);
  assert.match(single, /seq_range: 1-5/);
  assert.match(single, /title: "带:冒号\\n换行"/);
  assert.match(single, /单会话内容/);

  const dir2 = path.join(root, "separate-multi");
  await writer.writeSnapshot({
    dir: dir2,
    shortId: "aaa111",
    boundShortIds: ["aaa111", "bbb222"],
    content: "会话A的专属内容",
    retentionCount: 0,
  });
  await writer.writeSnapshot({
    dir: dir2,
    shortId: "bbb222",
    boundShortIds: ["aaa111", "bbb222"],
    content: "会话B的专属内容",
    retentionCount: 0,
  });

  const fileA = path.join(dir2, "HANDOFF_aaa111.md");
  const fileB = path.join(dir2, "HANDOFF_bbb222.md");
  assert.match(await readText(fileA), /session: aaa111/);
  assert.match(await readText(fileA), /会话A的专属内容/);
  assert.doesNotMatch(await readText(fileA), /会话B的专属内容/);
  assert.match(await readText(fileB), /session: bbb222/);
  assert.match(await readText(fileB), /会话B的专属内容/);
  assert.doesNotMatch(await readText(fileB), /会话A的专属内容/);
  assert.match(await readText(path.join(dir2, "INDEX.md")), /HANDOFF_aaa111\.md/);
  assert.match(await readText(path.join(dir2, "INDEX.md")), /HANDOFF_bbb222\.md/);
});

test("writeSnapshot sharedSection 模式：10 次并发交替写入不互相覆盖", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "shared");
  const jobs = [];
  for (let i = 0; i < 10; i += 1) {
    const shortId = i % 2 === 0 ? "sessA1" : "sessB2";
    const tag = `${shortId}-round-${i}`;
    jobs.push(writer.writeSnapshot({
      dir,
      shortId,
      content: `内容 ${tag}`,
      frontmatter: { seq_range: `${i + 1}-${i + 2}` },
      multiSessionMode: "sharedSection",
      retentionCount: 0,
    }));
  }
  const results = await Promise.all(jobs);
  assert.equal(results.length, 10);
  assert.equal(results.every((r) => r.mode === "sharedSection" && r.writtenPath === path.join(normalizeDir(dir), "HANDOFF.md")), true);

  const text = await readText(path.join(dir, "HANDOFF.md"));
  const startA = "<!-- session:sessA1 start -->";
  const endA = "<!-- session:sessA1 end -->";
  const startB = "<!-- session:sessB2 start -->";
  const endB = "<!-- session:sessB2 end -->";
  assert.equal(text.split(startA).length - 1, 1);
  assert.equal(text.split(endA).length - 1, 1);
  assert.equal(text.split(startB).length - 1, 1);
  assert.equal(text.split(endB).length - 1, 1);
  assert.ok(text.indexOf(startA) < text.indexOf(endA));
  assert.ok(text.indexOf(startB) < text.indexOf(endB));

  const sectionA = text.slice(text.indexOf(startA), text.indexOf(endA) + endA.length);
  const sectionB = text.slice(text.indexOf(startB), text.indexOf(endB) + endB.length);
  assert.match(sectionA, /<!-- meta: .*seq_range=/);
  assert.match(sectionA, /内容 sessA1-round-8/);
  assert.doesNotMatch(sectionA, /sessB2-round/);
  assert.match(sectionB, /内容 sessB2-round-9/);
  assert.doesNotMatch(sectionB, /sessA1-round/);

  const files = await fs.readdir(dir);
  assert.equal(files.some((name) => name.includes(".tmp-")), false);
});

test("appendSummary 纯追加两次，保留全部内容与游标范围", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "summary");

  const first = await writer.appendSummary({
    dir,
    shortId: "abc123",
    sessionId: "session-full-001",
    seqFrom: 1,
    seqTo: 5,
    contextWindow: 8000,
    lastInputTokens: 1200,
    content: "第一段摘要内容",
    retentionCount: 0,
  });
  await writer.appendSummary({
    dir,
    shortId: "abc123",
    sessionId: "session-full-001",
    seqFrom: 6,
    seqTo: 12,
    content: "第二段摘要内容",
    retentionCount: 0,
  });

  assert.equal(first.writtenPath, path.join(normalizeDir(dir), "summary.md"));
  const text = await readText(first.writtenPath);
  assert.match(text, /^# 记忆摘要（纯追加模式）\n/);
  assert.match(text, /消息 1-5/);
  assert.match(text, /消息 6-12/);
  assert.match(text, /session_id: `session-full-001`/);
  assert.match(text, /seq_range: `1-5`/);
  assert.match(text, /seq_range: `6-12`/);
  assert.match(text, /context_window: `8000`/);
  assert.match(text, /last_input_tokens: `1200`/);
  assert.ok(text.indexOf("第一段摘要内容") < text.indexOf("第二段摘要内容"));
});

test("retentionCount 控制日志清理（3 保留最新 3 个，0 不清理）", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "retention-3");
  for (let i = 0; i < 6; i += 1) {
    await writer.writeSnapshot({
      dir,
      shortId: "abc123",
      content: `快照 ${i}`,
      logContent: `日志 ${i}`,
      retentionCount: 3,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const logs3 = (await fs.readdir(path.join(dir, "logs"))).filter((name) => name.endsWith(".md")).sort();
  assert.equal(logs3.length, 3);
  assert.equal(logs3.every((name) => name.startsWith("abc123_")), true);
  assert.deepEqual(logs3.map((name) => name.slice(-8)), ["_0004.md", "_0005.md", "_0006.md"]);

  const dir0 = path.join(root, "retention-0");
  for (let i = 0; i < 6; i += 1) {
    await writer.writeSnapshot({
      dir: dir0,
      shortId: "abc123",
      content: `快照 ${i}`,
      logContent: `日志 ${i}`,
      retentionCount: 0,
    });
  }
  const logs0 = (await fs.readdir(path.join(dir0, "logs"))).filter((name) => name.endsWith(".md"));
  assert.equal(logs0.length, 6);
});

test("手写 INDEX.md 不被覆盖，托管标记下才更新", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "manual-index");
  const indexPath = path.join(dir, "INDEX.md");
  const manual = "# 我的手写索引\n\n请勿修改\n";
  await ensureMemoryStructure(dir);
  await fs.writeFile(indexPath, manual, "utf8");

  await writer.writeSnapshot({
    dir,
    shortId: "abc123",
    content: "快照内容",
    retentionCount: 0,
  });
  assert.equal(await readText(indexPath), manual);
});

test("withDirLock 串行执行同一目录临界区", async (t) => {
  const root = await makeTempRoot(t);
  const writer = createWriter();
  const dir = path.join(root, "lock");
  const order = [];
  await Promise.all([
    writer.withDirLock(dir, async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("first");
    }),
    writer.withDirLock(dir, async () => {
      order.push("second");
    }),
  ]);
  assert.deepEqual(order, ["first", "second"]);
});
