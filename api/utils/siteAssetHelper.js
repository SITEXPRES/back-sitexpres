import fs from "fs/promises";
import fsSync from "fs";
import path from "path";

/**
 * Remove qualquer vínculo de URLs apontando para o servidor back.sitexpres.com.br,
 * convertendo os caminhos para caminhos relativos locais (ex: ./images/logo.png).
 *
 * @param {string} htmlContent - Código HTML do site
 * @returns {string} HTML sanitizado com caminhos relativos
 */
export function desatrelarHtmlSitexpress(htmlContent) {
  if (!htmlContent || typeof htmlContent !== "string") return htmlContent;

  // Substitui URLs absolutas ou relativas do backend (/uploads/logos/ ou /uploads/images/)
  // por caminhos locais relativos ./images/
  // Ex: https://back.sitexpres.com.br/uploads/logos/123.png -> ./images/123.png
  // Ex: /uploads/logos/123.png -> ./images/123.png
  let sanitized = htmlContent.replace(
    /(?:https?:\/\/(?:back\.sitexpres\.com\.br|localhost:[0-9]+))?\/uploads\/(?:logos|images)\/([a-zA-Z0-9_.-]+)/gi,
    "./images/$1"
  );

  return sanitized;
}

/**
 * Coleta todos os arquivos (imagens/logos) atrelados a um projeto,
 * verificando o upload atual, o HTML no disco local e com fallback remoto (HTTP)
 * para garantir que o ZIP baixado nunca fique sem imagens.
 *
 * @param {string} id_projeto - ID do projeto
 * @param {string} htmlContent - Código HTML do site
 * @param {object|null} currentFile - Arquivo enviado na requisição atual (req.file ou req.files)
 * @param {object|null} dbClientOrPool - Conexão ou pool PostgreSQL
 * @param {string|null} subdominio - Subdomínio do projeto (ex: meudominio.sitexpres.com.br)
 * @returns {Promise<Array<{localPath?: string, buffer?: Buffer, remoteName: string, remoteSubdir: string}>>}
 */
export async function coletarArquivosProjeto(id_projeto, htmlContent, currentFile = null, dbClientOrPool = null, subdominio = null) {
  const arquivos = [];
  const adicionados = new Set();

  const diretoriosBusca = [
    path.join(process.cwd(), "uploads", "logos"),
    path.join(process.cwd(), "uploads", "images"),
    path.join(process.cwd(), "api", "uploads", "logos"),
    path.join(process.cwd(), "api", "uploads", "images"),
    path.join(process.cwd(), "uploads"),
    path.join(process.cwd(), "api", "uploads"),
    path.resolve("uploads/logos"),
    path.resolve("uploads/images"),
    path.resolve("api/uploads/logos"),
    path.resolve("api/uploads/images")
  ];

  // Helper para verificar existência no disco
  function encontrarArquivoNoDisco(filename) {
    if (!filename) return null;
    for (const dir of diretoriosBusca) {
      const full = path.join(dir, filename);
      if (fsSync.existsSync(full)) return full;
    }
    return null;
  }

  // Helper para buscar arquivo via HTTP caso não esteja local no disco
  async function baixarArquivoRemoto(filename) {
    if (!filename) return null;
    const urlsCandidatas = [];

    // Se temos subdomínio conhecido (ex: sugestodesubdom.sitexpres.com.br)
    if (subdominio) {
      const host = subdominio.includes(".") ? subdominio : `${subdominio}.sitexpres.com.br`;
      urlsCandidatas.push(`https://${host}/images/${filename}`);
      urlsCandidatas.push(`https://${host}/${filename}`);
    }

    // URLs do backend de uploads
    urlsCandidatas.push(`https://back.sitexpres.com.br/uploads/logos/${filename}`);
    urlsCandidatas.push(`https://back.sitexpres.com.br/uploads/images/${filename}`);

    for (const url of urlsCandidatas) {
      try {
        const resp = await fetch(url, {
          headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
          signal: AbortSignal.timeout(4000)
        });
        if (resp.ok) {
          const ab = await resp.arrayBuffer();
          if (ab && ab.byteLength > 0) {
            return Buffer.from(ab);
          }
        }
      } catch (e) {
        // Ignora e tenta próxima URL
      }
    }
    return null;
  }

  async function processarArquivo(filename) {
    if (!filename || adicionados.has(filename)) return;

    // 1. Tenta achar no disco local
    const localPath = encontrarArquivoNoDisco(filename);
    if (localPath) {
      arquivos.push({
        localPath,
        remoteName: filename,
        remoteSubdir: "images"
      });
      adicionados.add(filename);
      return;
    }

    // 2. Se não estiver no disco, tenta baixar via HTTP (subdomínio ou back.sitexpres)
    try {
      const buffer = await baixarArquivoRemoto(filename);
      if (buffer) {
        arquivos.push({
          buffer,
          remoteName: filename,
          remoteSubdir: "images"
        });
        adicionados.add(filename);
        return;
      }
    } catch (err) {
      console.warn(`⚠️ Não foi possível recuperar arquivo remoto: ${filename}`, err.message);
    }
  }

  // 1. Arquivo(s) recebido(s) na requisição atual (suporte a array ou único)
  const filesArray = Array.isArray(currentFile)
    ? currentFile                              // req.files (múltiplos)
    : currentFile ? [currentFile] : [];        // req.file (único, legado)

  for (const file of filesArray) {
    if (file && file.path) {
      const filename = file.filename || path.basename(file.path);
      if (!adicionados.has(filename)) {
        arquivos.push({
          localPath: path.resolve(file.path),
          remoteName: filename,
          remoteSubdir: "images"
        });
        adicionados.add(filename);
      }
    }
  }

  // 2. Extrair arquivos referenciados no HTML
  if (htmlContent && typeof htmlContent === "string") {
    // A. Imagens em /images/ ou ./images/
    const regexImg = /(?:src|href|url\()=?["']?(?:\.|\/)?\/?images\/([a-zA-Z0-9_.-]+)["'\)]?/gi;
    let match;
    while ((match = regexImg.exec(htmlContent)) !== null) {
      await processarArquivo(match[1]);
    }

    // B. Imagens em /uploads/logos/ ou /uploads/images/
    const regexUploads = /(?:https?:\/\/[^\/]+)?\/uploads\/(?:logos|images)\/([a-zA-Z0-9_.-]+)/gi;
    let matchUpload;
    while ((matchUpload = regexUploads.exec(htmlContent)) !== null) {
      await processarArquivo(matchUpload[1]);
    }
  }

  // 3. Consultar imagens anteriores salvas no banco para o projeto
  if (id_projeto && dbClientOrPool) {
    try {
      const prev = await dbClientOrPool.query(
        `SELECT image_path FROM generated_sites WHERE id_projeto = $1 AND image_path IS NOT NULL ORDER BY created_at DESC LIMIT 10`,
        [id_projeto]
      );
      for (const row of prev.rows) {
        if (!row.image_path) continue;
        const filename = path.basename(row.image_path);
        await processarArquivo(filename);
      }
    } catch (e) {
      console.warn("⚠️ Aviso ao buscar imagens históricas do projeto:", e.message);
    }
  }

  return arquivos;
}

/**
 * Empacota um diretório de build Vite (dist / public_html) tornando o index.html
 * 100% autossuficiente (inline CSS + módulos JS empacotados em Base64/Blob + imagens leves em Data URI).
 * Isso elimina erros de MIME type ("text/html" em /assets/*.js), erros de CORS em localhost/file://,
 * problemas de subpasta e falhas quando o cliente esquece de enviar a pasta assets/.
 */
export async function empacotarDiretorioAutossuficiente(dirPath) {
  const assetsDir = path.join(dirPath, "assets");
  const imagesDir = path.join(dirPath, "images");
  const indexHtmlPath = path.join(dirPath, "index.html");

  if (!fsSync.existsSync(indexHtmlPath) || !fsSync.existsSync(assetsDir)) {
    return false;
  }

  const mimeByExt = {
    ".webp": "image/webp",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon"
  };

  // 1. Coleta imagens até 2MB como Data URI para blindar contra esquecimento da pasta images/
  const imageDataMap = new Map();
  if (fsSync.existsSync(imagesDir)) {
    for (const imgFile of await fs.readdir(imagesDir)) {
      const fullImg = path.join(imagesDir, imgFile);
      const stat = await fs.stat(fullImg);
      if (stat.isFile() && stat.size <= 2 * 1024 * 1024) {
        const ext = path.extname(imgFile).toLowerCase();
        const mime = mimeByExt[ext] || "application/octet-stream";
        const b64 = (await fs.readFile(fullImg)).toString("base64");
        imageDataMap.set(imgFile, `data:${mime};base64,${b64}`);
      }
    }
  }

  function replaceImagePaths(str) {
    let out = str;
    for (const [imgName, dataUri] of imageDataMap.entries()) {
      const escaped = imgName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`(?:\\.|\\/)?\\/?images\\/${escaped}`, "g");
      out = out.replace(re, () => dataUri);
    }
    out = out.replace(/(["'`])\/images\//g, "$1./images/");
    return out;
  }

  // 2. Lê todos os CSS e JS da pasta assets/ e mapeia dependências entre chunks
  const assetFiles = await fs.readdir(assetsDir);
  const cssContents = [];
  const rawJsChunks = new Map(); // filename -> { code, deps: [] }

  for (const f of assetFiles) {
    const fullPath = path.join(assetsDir, f);
    const stat = await fs.stat(fullPath);
    if (!stat.isFile()) continue;

    if (f.endsWith(".css")) {
      let css = await fs.readFile(fullPath, "utf8");
      css = replaceImagePaths(css);
      cssContents.push(`/* ${f} */\n${css}`);
    } else if (f.endsWith(".js") || f.endsWith(".mjs")) {
      let js = await fs.readFile(fullPath, "utf8");
      const deps = new Set();
      const depRegex = /(?:from|import)\s*\(?\s*["']\.\/([^"']+)["']/g;
      let m;
      while ((m = depRegex.exec(js)) !== null) {
        deps.add(m[1]);
      }

      js = js
        .replace(/(from\s*["'])\.\/([^"']+)(["'])/g, "$1__SITEXPRES_CHUNK__:$2$3")
        .replace(/(import\s*["'])\.\/([^"']+)(["'])/g, "$1__SITEXPRES_CHUNK__:$2$3")
        .replace(/(import\s*\(\s*["'])\.\/([^"']+)(["']\s*\))/g, "$1__SITEXPRES_CHUNK__:$2$3");

      js = replaceImagePaths(js);
      rawJsChunks.set(f, { code: js, deps: Array.from(deps) });
    }
  }

  if (rawJsChunks.size === 0) return false;

  // Ordenação topológica para que dependências sejam instanciadas em Blob antes dos módulos que as importam
  const orderedChunks = [];
  const visited = new Set();
  function visitChunk(name) {
    if (visited.has(name) || !rawJsChunks.has(name)) return;
    visited.add(name);
    const info = rawJsChunks.get(name);
    for (const dep of info.deps) {
      visitChunk(dep);
    }
    orderedChunks.push([name, info.code]);
  }
  for (const name of rawJsChunks.keys()) {
    visitChunk(name);
  }

  async function transformHtmlFile(htmlPath) {
    let html = await fs.readFile(htmlPath, "utf8");

    const entryMatch = html.match(/<script[^>]+type=["']module["'][^>]+src=["'](?:\.|\/)?\/?assets\/([^"']+)["'][^>]*>\s*<\/script>/i);
    if (!entryMatch) return;
    const entryFileName = entryMatch[1];

    const favPath = path.join(dirPath, "favicon.svg");
    if (fsSync.existsSync(favPath)) {
      const favB64 = (await fs.readFile(favPath)).toString("base64");
      html = html.replace(/href=["']\/?favicon\.svg["']/gi, () => `href="data:image/svg+xml;base64,${favB64}"`);
    }

    // Remove tags externas de /assets/
    html = html
      .replace(/<script[^>]+src=["'](?:\.|\/)?\/?assets\/[^"']+["'][^>]*>\s*<\/script>\s*/gi, "")
      .replace(/<link[^>]+rel=["']modulepreload["'][^>]+href=["'](?:\.|\/)?\/?assets\/[^"']+["'][^>]*>\s*/gi, "")
      .replace(/<link[^>]+href=["'](?:\.|\/)?\/?assets\/[^"']+["'][^>]+rel=["']modulepreload["'][^>]*>\s*/gi, "")
      .replace(/<link[^>]+rel=["']stylesheet["'][^>]+href=["'](?:\.|\/)?\/?assets\/[^"']+["'][^>]*>\s*/gi, "")
      .replace(/<link[^>]+href=["'](?:\.|\/)?\/?assets\/[^"']+["'][^>]+rel=["']stylesheet["'][^>]*>\s*/gi, "");

    html = replaceImagePaths(html);

    const inlineStyles = cssContents.length > 0
      ? `  <style id="sitexpres-styles">\n${cssContents.join("\n")}\n  </style>\n`
      : "";

    const chunkTags = orderedChunks.map(([fname, code]) => {
      const b64 = Buffer.from(code, "utf8").toString("base64");
      return `  <script type="sitexpres-chunk" data-chunk="${fname}">${b64}</script>`;
    });

    const bootScript = `  <script>
    (function() {
      var nodes = document.querySelectorAll('script[type="sitexpres-chunk"]');
      var blobUrls = {};
      var decoder = new TextDecoder('utf-8');
      for (var i = 0; i < nodes.length; i++) {
        var name = nodes[i].getAttribute('data-chunk');
        var bin = atob(nodes[i].textContent.trim());
        var bytes = new Uint8Array(bin.length);
        for (var j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
        var code = decoder.decode(bytes);
        for (var dep in blobUrls) {
          if (Object.prototype.hasOwnProperty.call(blobUrls, dep)) {
            code = code.split('__SITEXPRES_CHUNK__:' + dep).join(blobUrls[dep]);
          }
        }
        var blob = new Blob([code], { type: 'text/javascript;charset=utf-8' });
        blobUrls[name] = URL.createObjectURL(blob);
      }
      var entryUrl = blobUrls['${entryFileName}'];
      if (entryUrl) {
        var mod = document.createElement('script');
        mod.type = 'module';
        mod.src = entryUrl;
        document.head.appendChild(mod);
      }
    })();
  </script>`;

    html = html.replace("</head>", () => `${inlineStyles}</head>`);
    html = html.replace("</body>", () => `${chunkTags.join("\n")}\n${bootScript}\n</body>`);

    await fs.writeFile(htmlPath, html, "utf8");
  }

  await transformHtmlFile(indexHtmlPath);

  // Transforma também subpastas de rotas SEO (ex: sobre/index.html) se existirem
  for (const item of await fs.readdir(dirPath)) {
    const subPath = path.join(dirPath, item);
    const st = await fs.stat(subPath);
    if (st.isDirectory() && item !== "assets" && item !== "images") {
      const subIndex = path.join(subPath, "index.html");
      if (fsSync.existsSync(subIndex)) {
        await transformHtmlFile(subIndex);
      }
    }
  }

  // Remove a pasta assets/ redundante para manter o ZIP enxuto (~150KB) e à prova de falhas de upload
  await fs.rm(assetsDir, { recursive: true, force: true }).catch(() => {});

  return true;
}
