import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserFilename, documentPassages, KNOWLEDGE_BYTES, validateFile } from "../src/knowledge/knowledge-file";
import { KnowledgeGbrainService } from "../src/knowledge/knowledge-gbrain.service";
import type { McpService } from "../src/mcp/mcp.service";

function file(name: string, buffer: Buffer) {
  return validateFile({ originalname: name, buffer, mimetype: "application/octet-stream" });
}

function samplePdf() {
  const lines = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    ...[6, 7].map(stream => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents ${stream} 0 R /Resources << /Font << /F1 5 0 R >> >> >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...["first", "second"].map(word => {
      const body = `BT /F1 16 Tf 20 200 Td (${word}) Tj ET\n`;
      return `<< /Length ${body.length} >>\nstream\n${body}endstream`;
    }),
  ];
  let text = "%PDF-1.4\n";
  const positions = [0];
  for (const [i, line] of lines.entries()) {
    positions.push(text.length);
    text += `${i + 1} 0 obj\n${line}\nendobj\n`;
  }
  const start = text.length;
  text += `xref\n0 ${positions.length}\n0000000000 65535 f \n`;
  for (const n of positions.slice(1)) text += String(n).padStart(10, "0") + " 00000 n \n";
  return Buffer.from(text + `trailer << /Size ${positions.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`);
}

test("PDF and DOCX yield located passages, malformed files report processing failure", async () => {
  const pdf = await documentPassages(file("terms.pdf", samplePdf()));
  assert.deepEqual(pdf.map(p => p.text), ["first", "second"]);
  assert.match(pdf[1].location, /^p\. 2,/);
  for (const namespace of ["http://schemas.openxmlformats.org/wordprocessingml/2006/main", "http://purl.oclc.org/ooxml/wordprocessingml/main"]) {
    const xml = `<w:document xmlns:w="${namespace}"><w:body><w:p><w:r><w:t>Договор</w:t></w:r></w:p></w:body></w:document>`;
    const bytes = execFileSync("python3", ["-c", [
      "import io,sys,zipfile", "buf=io.BytesIO()", "with zipfile.ZipFile(buf,'w') as f: f.writestr('word/document.xml',sys.stdin.buffer.read())",
      "sys.stdout.buffer.write(buf.getvalue())",
    ].join("\n")], { input: xml });
    assert.equal((await documentPassages(file("terms.docx", bytes)))[0].text, "Договор");
  }
  await assert.rejects(documentPassages(file("broken.docx", Buffer.from("bad zip"))));
  await assert.rejects(documentPassages(file("binary.txt", Buffer.from([0xff]))));
});

test("library accepts 20 MiB documents and preserves text above the meeting limit", async () => {
  assert.equal(browserFilename(Buffer.from("Договор.pdf").toString("latin1")), "Договор.pdf");
  assert.doesNotThrow(() => file("limit.txt", Buffer.alloc(KNOWLEDGE_BYTES)));
  assert.throws(() => file("large.txt", Buffer.alloc(KNOWLEDGE_BYTES + 1)));
  await assert.rejects(documentPassages(file("empty.txt", Buffer.alloc(KNOWLEDGE_BYTES, 32))), /no extractable text/);
  const text = "word ".repeat(250000) + "END OF DOCUMENT";
  const passages = await documentPassages(file("notes.md", Buffer.from(text)));
  assert.ok(passages.at(-1)?.text.endsWith("END OF DOCUMENT"));
});

test("page retrieval binds the exact page and federated source and uses fresh provider content", async () => {
  const owner = randomUUID(), connection = randomUUID();
  let hosted = false;
  let row: Record<string, unknown> = { source_id: "team", slug: "terms", compiled_truth: "Current terms" };
  const gbrain = new KnowledgeGbrainService({
    async searchLibraryPages() {
      const hit = hosted ? { id: "immutable", title: "Terms" } : { source_id: "team", slug: "terms", title: "Terms" };
      return { hosted, result: { structuredContent: { results: [hit, hit] }, content: [] } };
    },
    async callReadTool(userId: string, connId: string, tool: string, args: unknown) {
      assert.deepEqual([userId, connId, tool, args], [owner, connection, "get_page", { source_id: "team", slug: "terms", fuzzy: false }]);
      return { structuredContent: row, content: [] };
    },
    async fetchLibraryPage(userId: string, connId: string, id: string) {
      assert.deepEqual([userId, connId, id], [owner, connection, "immutable"]);
      return { content: [{ type: "text", text: JSON.stringify(row) }] };
    },
  } as unknown as McpService);
  const { pages } = await gbrain.search(owner, connection, "terms");
  assert.equal(pages.length, 1);
  const read = (id: string) => gbrain.readPage(owner, connection, id);
  assert.equal((await read(pages[0].id))?.text, "Current terms");
  row.compiled_truth = "paragraph ".repeat(1800) + "Mandatory acceptance milestone";
  assert.ok((await read(pages[0].id))?.text.endsWith("Mandatory acceptance milestone"));
  row.source_id = "another";
  assert.equal(await read(pages[0].id), null);
  row = { id: "immutable", text: "Updated hosted terms", url: "https://example.org/page" };
  hosted = true;
  const { pages: hits } = await gbrain.search(owner, connection, "terms");
  assert.equal((await read(hits[0].id))?.url, "https://example.org/page");
  row.id = "different";
  assert.equal(await read(hits[0].id), null);
});

test("upload, Drive and page imports store one account-owned index and preserve failed processing states", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFile } = await import("node:fs/promises");
  const { KnowledgeImportService } = await import("../src/knowledge/knowledge-import.service");
  const pg = new PGlite();
  try {
    await pg.exec(`CREATE TABLE app_users (id uuid PRIMARY KEY);
      CREATE TABLE people (id uuid PRIMARY KEY); CREATE TABLE mcp_connections(id uuid PRIMARY KEY,user_id uuid,status text);
      CREATE TABLE meetings(id uuid,user_id uuid,UNIQUE(id,user_id)); CREATE TABLE meeting_briefings(meeting_id uuid PRIMARY KEY); CREATE TABLE auth_identities(user_id uuid,provider text,subject text)`);
    await pg.exec(await readFile("prisma/migrations/20261126180000_knowledge_library/migration.sql", "utf8"));
    await pg.exec(await readFile("prisma/migrations/20261126181000_knowledge_digest/migration.sql", "utf8"));
    const db = { query: pg.query.bind(pg), transaction<T>(run: (tx: unknown) => Promise<T>) {
      return pg.transaction(tx => run({ async query(sql: string, values: unknown[]) {
        const { rows, affectedRows } = await tx.query(sql, values);
        return { rows, rowCount: rows.length || affectedRows };
      } }));
    } };
    const owner = randomUUID(), other = randomUUID(), conn = randomUUID();
    await pg.query("INSERT INTO app_users VALUES ($1),($2)", [owner,other]);
    await pg.query("INSERT INTO mcp_connections VALUES ($1,$2,'connected')", [conn,owner]);
    const upload = { originalname: "notes.txt", buffer: Buffer.from("Accepted scope"), mimetype: "text/plain" };
    let driveFile = upload;
    let beforeDownload: (() => Promise<void>) | undefined;
    const google = { async prepareSelectedFile() { return { download: async () => {
      const current = driveFile;
      await beforeDownload?.();
      return current;
    }, subject: "linked", fileId: "selected" }; } };
    const gbrain = { async search() { return { pages: [{ id: "page" }] }; },
      async readPage() { return { title: "Verified" }; } };
    const imports = new KnowledgeImportService(db as never,google as never,gbrain as never);
    const first = await imports.document(owner, upload);
    assert.equal((await imports.document(owner, upload)).id, first.id);
    assert.notEqual((await imports.document(other, upload)).id, first.id);
    assert.deepEqual((await pg.query("SELECT text,location FROM knowledge_passages WHERE item_id=$1", [first.id])).rows,
      [{ text: "Accepted scope", location: "chars 1–14" }]);
    await assert.rejects(imports.drive(owner, {}));
    await pg.query("INSERT INTO auth_identities VALUES ($1,'google','linked')", [owner]);
    const drive = await imports.drive(owner, {});
    assert.equal(drive.status, "ready");
    const meeting = randomUUID(), secondMeeting = randomUUID(), decision = randomUUID();
    await pg.query("INSERT INTO meetings VALUES ($1,$3),($2,$3)", [meeting,secondMeeting,owner]);
    await pg.query("INSERT INTO knowledge_items(id,user_id,title,kind,source_id) VALUES ($1,$2,'Decision','decision',$3)", [decision,owner,drive.id]);
    await pg.query("INSERT INTO meeting_knowledge_sources VALUES ($1,$2,$3,0),($4,$2,$5,0)", [meeting,owner,drive.id,secondMeeting,decision]);
    await pg.query("INSERT INTO meeting_briefings VALUES ($1),($2)", [meeting,secondMeeting]);
    assert.equal((await imports.drive(owner, {})).id, drive.id);
    assert.equal((await pg.query("SELECT * FROM meeting_briefings")).rows.length, 2);
    driveFile = { ...upload, buffer: Buffer.from("Revised scope") };
    assert.equal((await imports.drive(owner, {})).id, drive.id);
    assert.equal((await pg.query("SELECT * FROM meeting_briefings")).rows.length, 0);
    assert.deepEqual((await pg.query("SELECT text FROM knowledge_passages WHERE item_id=$1", [drive.id])).rows, [{ text: "Revised scope" }]);
    driveFile = { ...upload, buffer: Buffer.from([0xff]) };
    await assert.rejects(imports.drive(owner, {}));
    assert.deepEqual((await pg.query("SELECT text FROM knowledge_passages WHERE item_id=$1", [drive.id])).rows, [{ text: "Revised scope" }]);
    driveFile = { ...upload, buffer: Buffer.from("Delayed update") };
    beforeDownload = async () => {
      beforeDownload = undefined;
      driveFile = { ...upload, buffer: Buffer.from("Newest update") };
      await imports.drive(owner, {});
    };
    await assert.rejects(imports.drive(owner, {}), /changed during import/);
    assert.deepEqual((await pg.query("SELECT text FROM knowledge_passages WHERE item_id=$1", [drive.id])).rows, [{ text: "Newest update" }]);
    await assert.rejects(imports.document(owner, { ...upload, buffer: Buffer.from([0xff]) }));
    assert.equal((await pg.query("SELECT title FROM knowledge_items WHERE status='failed'")).rows.length, 1);
    const page = { connection_id: conn, query: "verified", page_id: "page" };
    assert.equal((await imports.importPage(owner, page)).title, "Verified");
    await assert.rejects(imports.importPage(other, page));
    await assert.rejects(imports.importPage(owner, { ...page, page_id: "outside-search" }));
    await pg.query("UPDATE mcp_connections SET status='revoked'");
    await assert.rejects(imports.importPage(owner, page));
  } finally { await pg.close(); }
});
