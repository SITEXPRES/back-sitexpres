import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CONTEXT_DIR = path.join(__dirname, "../cache/promax_context");

function sanitizeId(id) {
  return String(id || "default").replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Extrai um resumo estruturado e leve (sem gastar tokens de IA) a partir dos arquivos do projeto.
 */
export function buildProjectContextSummary({ projectId, projectName, descricao, database, files = [], lastPrompt = null, previousContext = null }) {
  const indexJs = files.find((f) => f.path === "index.js")?.content || "";
  const indexHtml = files.find((f) => f.path === "public/index.html")?.content || "";
  const pkgJsonRaw = files.find((f) => f.path === "package.json")?.content || "";

  // 1. Tabelas SQL
  const tables = [];
  const tableRegex = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_."]+)/gi;
  let m;
  while ((m = tableRegex.exec(indexJs)) !== null) {
    const tName = m[1].replace(/"/g, "");
    if (!tables.includes(tName)) tables.push(tName);
  }

  // 2. Rotas REST
  const routes = [];
  const routeRegex = /\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)['"`]/gi;
  while ((m = routeRegex.exec(indexJs)) !== null) {
    const sig = `${m[1].toUpperCase()} ${m[2]}`;
    if (!routes.includes(sig)) routes.push(sig);
  }

  // 3. Dependências
  let dependencies = [];
  try {
    const pkg = JSON.parse(pkgJsonRaw);
    dependencies = Object.keys(pkg.dependencies || {});
  } catch (_) {}

  // 4. IDs/Seções/Modais principais do HTML
  const uiIds = [];
  const idRegex = /\bid=["']([a-zA-Z0-9_-]{2,40})["']/g;
  while ((m = idRegex.exec(indexHtml)) !== null && uiIds.length < 40) {
    if (!uiIds.includes(m[1])) uiIds.push(m[1]);
  }

  const recentEdits = Array.isArray(previousContext?.recentEdits) ? [...previousContext.recentEdits] : [];
  if (lastPrompt) {
    recentEdits.push({
      at: new Date().toISOString(),
      prompt: String(lastPrompt).slice(0, 240),
    });
  }

  return {
    projectId: String(projectId || ""),
    projectName: projectName || "",
    descricao: descricao || previousContext?.descricao || "",
    databaseName: database?.name || previousContext?.databaseName || "",
    updatedAt: new Date().toISOString(),
    dependencies,
    tables,
    routes,
    uiIds,
    fileStats: files
      .filter((f) => typeof f.content === "string" && f.encoding !== "base64")
      .map((f) => ({
        path: f.path,
        chars: f.content.length,
        lines: f.content.split("\n").length,
      })),
    recentEdits: recentEdits.slice(-6),
  };
}

/**
 * Formata o contexto em Markdown compacto para leitura rápida e envio barato à IA.
 */
export function formatContextMarkdown(summary) {
  const lines = [
    `# Contexto do Projeto: ${summary.projectName || summary.projectId}`,
    summary.descricao ? `**Descrição:** ${summary.descricao}` : null,
    summary.databaseName ? `**Banco PostgreSQL:** ${summary.databaseName}` : null,
    summary.dependencies?.length ? `**Dependências:** ${summary.dependencies.join(", ")}` : null,
    summary.tables?.length ? `**Tabelas SQL:** ${summary.tables.join(", ")}` : null,
    summary.routes?.length ? `**Rotas API:**\n${summary.routes.map((r) => `- ${r}`).join("\n")}` : null,
    summary.uiIds?.length ? `**Elementos/IDs UI:** ${summary.uiIds.slice(0, 25).join(", ")}` : null,
    summary.recentEdits?.length
      ? `**Últimas edições:**\n${summary.recentEdits.map((e) => `- [${e.at}] ${e.prompt}`).join("\n")}`
      : null,
  ].filter(Boolean);

  return lines.join("\n\n");
}

export async function saveProjectContext(projectId, summary) {
  if (!projectId || !summary) return null;
  try {
    await fs.mkdir(CONTEXT_DIR, { recursive: true });
    const safeId = sanitizeId(projectId);
    const jsonPath = path.join(CONTEXT_DIR, `${safeId}.json`);
    const mdPath = path.join(CONTEXT_DIR, `${safeId}.md`);
    const markdown = formatContextMarkdown(summary);

    await Promise.all([
      fs.writeFile(jsonPath, JSON.stringify(summary, null, 2), "utf8"),
      fs.writeFile(mdPath, markdown, "utf8"),
    ]);

    return { jsonPath, mdPath, markdown };
  } catch (err) {
    console.warn("[PROMAX_CONTEXT] ⚠️ Erro ao salvar contexto do projeto:", err.message);
    return null;
  }
}

export async function loadProjectContext(projectId) {
  if (!projectId) return null;
  try {
    const safeId = sanitizeId(projectId);
    const jsonPath = path.join(CONTEXT_DIR, `${safeId}.json`);
    const raw = await fs.readFile(jsonPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      ...parsed,
      markdown: formatContextMarkdown(parsed),
    };
  } catch (_) {
    return null;
  }
}
