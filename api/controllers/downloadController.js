import "dotenv/config";
import fsSync from "fs";
import fs from "fs/promises";
import path from "path";
import ftp from "basic-ftp";
import pool from "../config/db.js";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const archiver = require("archiver");
import { desatrelarHtmlSitexpress, coletarArquivosProjeto, empacotarDiretorioAutossuficiente } from "../utils/siteAssetHelper.js";

function getArchiverInstance() {
  if (archiver && archiver.ZipArchive) {
    return new archiver.ZipArchive({ zlib: { level: 9 } });
  } else if (archiver && archiver.default && archiver.default.ZipArchive) {
    return new archiver.default.ZipArchive({ zlib: { level: 9 } });
  } else if (typeof archiver === 'function') {
    return archiver('zip', { zlib: { level: 9 } });
  } else if (archiver && typeof archiver.create === 'function') {
    return archiver.create('zip', { zlib: { level: 9 } });
  } else if (archiver && typeof archiver.default === 'function') {
    return archiver.default('zip', { zlib: { level: 9 } });
  }
  throw new Error("Archiver não é suportado: " + typeof archiver);
}

export const downloadSite = async (req, res) => {
  const { id } = req.params;
  const tipo = (req.query.tipo || req.query.type || 'vps').toLowerCase(); // 'hospedagem' ou 'vps'

  try {
    // 1. Busca dados do site no banco (suporta id_projeto, subdominio ou ID numérico)
    const siteRes = await pool.query(
      `SELECT g.user_id, g.html_content, g.js_content, g.name, g.id_projeto, g.subdominio, s.metadata, s.site_url
       FROM generated_sites g
       LEFT JOIN (
         SELECT DISTINCT ON (id_projeto) id_projeto, metadata, site_url 
         FROM public.sites 
         ORDER BY id_projeto, id DESC
       ) s ON s.id_projeto = g.id_projeto
       WHERE (g.id_projeto = $1 OR g.subdominio = $1 OR g.id::text = $1) AND g.status = 'ativo' 
       ORDER BY g.created_at DESC LIMIT 1`,
      [id]
    );

    if (siteRes.rows.length === 0 || !siteRes.rows[0].html_content) {
      return res.status(404).json({ success: false, message: "Site não encontrado para download" });
    }

    // ─────────────────────────────────────────────────────────────
    // VERIFICAÇÃO DE PLANO ATIVO (Modelo Lovable SaaS)
    // Para baixar código e ZIP, o usuário precisa ter plano ativo.
    // ─────────────────────────────────────────────────────────────
    const siteOwnerId = siteRes.rows[0].user_id;
    if (siteOwnerId) {
      const subCheck = await pool.query(
        `SELECT plan, is_active FROM public.user_subscriptions 
         WHERE user_id = $1 AND is_active = true 
         ORDER BY id DESC LIMIT 1`,
        [siteOwnerId]
      );

      const hasActivePlan = subCheck.rows.length > 0 && subCheck.rows[0].is_active && subCheck.rows[0].plan !== 'free';

      if (!hasActivePlan) {
        if (req.headers.accept && req.headers.accept.includes('text/html')) {
          const frontendUrl = process.env.FRONTEND_URL || 'https://sitexpres.com.br';
          return res.status(403).send(`
            <!DOCTYPE html>
            <html lang="pt-BR">
            <head>
              <meta charset="UTF-8">
              <title>Plano Inativo - Sitexpres</title>
              <style>
                body { font-family: sans-serif; background: #0f172a; color: #fff; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
                .box { background: #1e293b; padding: 40px; border-radius: 12px; max-width: 500px; text-align: center; border: 1px solid #334155; }
                h2 { color: #f87171; margin-top: 0; }
                p { color: #94a3b8; font-size: 16px; line-height: 1.5; }
                a { display: inline-block; margin-top: 20px; background: #06b6d4; color: #fff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; }
                a:hover { background: #0891b2; }
              </style>
            </head>
            <body>
              <div class="box">
                <h2>⚠️ Download Bloqueado</h2>
                <p>Para baixar os arquivos e o código-fonte do seu projeto, é necessário possuir um plano ativo no Sitexpres.</p>
                <p>Regularize sua mensalidade pendente na aba de Faturas para liberar todos os downloads e exportações.</p>
                <a href="${frontendUrl}/faturas">Acessar Minhas Faturas</a>
              </div>
            </body>
            </html>
          `);
        }
        return res.status(403).json({
          success: false,
          message: "Recurso bloqueado: É necessário possuir um plano ativo para baixar os arquivos do site. Regularize sua fatura para liberar o download.",
          code: "PLAN_INACTIVE",
          redirect: "/faturas"
        });
      }
    }

    const { html_content, js_content, name, subdominio } = siteRes.rows[0];
    let isPromax = false;
    if (siteRes.rows[0].metadata) {
      try {
        const meta = typeof siteRes.rows[0].metadata === 'string'
          ? JSON.parse(siteRes.rows[0].metadata)
          : siteRes.rows[0].metadata;
        isPromax = !!meta?.is_promax;
      } catch (e) {}
    }

    const safeName = (name || `site-${id}`).replace(/\s+/g, '-').toLowerCase();

    // ─────────────────────────────────────────────────────────────
    // CASO 1: HOSPEDAGEM COMPARTILHADA (DirectAdmin / cPanel)
    // ─────────────────────────────────────────────────────────────
    if (tipo === 'hospedagem') {
      if (isPromax) {
        return res.status(400).json({ 
          success: false, 
          message: "Sistemas Pro Max com banco de dados PostgreSQL rodam exclusivamente em VPS com Docker." 
        });
      }

      // 1. Tenta baixar a árvore completa (rotas de SEO, assets, images, etc.) diretamente do DirectAdmin
      const subdominioCompleto = subdominio ? (subdominio.includes('.') ? subdominio : `${subdominio}.sitexpres.com.br`) : null;
      let baixouDoDirectAdmin = false;

      if (subdominioCompleto) {
        const tmpDir = path.join(process.cwd(), "tmp", `da_download_${Date.now()}_${Math.random().toString(36).substring(7)}`);
        const ftpHosts = ["ftp.sitexpres.com.br", "srv3br.com.br"];

        try {
          const existeHosp = await pool.query(`SELECT * FROM hospedagens WHERE id_projeto = $1 LIMIT 1`, [id]);
          let ftpUser = process.env.user_directamin || "sitexpres";
          let ftpPass = process.env.pass_directamin || "SNLBvZykJcyXzgCZD7u3";
          let remoteDir = `/domains/${subdominioCompleto}/public_html`;

          if (existeHosp.rows.length > 0) {
            ftpUser = existeHosp.rows[0].username || ftpUser;
            ftpPass = existeHosp.rows[0].senha || ftpPass;
            if (existeHosp.rows[0].dominio) {
              remoteDir = `/domains/${existeHosp.rows[0].dominio}/public_html`;
            }
          }

          if (!fsSync.existsSync(tmpDir)) {
            await fs.mkdir(tmpDir, { recursive: true });
          }

          for (const host of ftpHosts) {
            const clientFTP = new ftp.Client();
            clientFTP.ftp.verbose = false;
            clientFTP.ftp.timeout = 25000;
            try {
              await clientFTP.access({
                host,
                user: ftpUser,
                password: ftpPass,
                secure: false
              });

              await clientFTP.downloadToDir(tmpDir, remoteDir);

              const arquivosBaixados = await fs.readdir(tmpDir);
              if (arquivosBaixados.length > 0) {
                // Ajusta .htaccess para blindar MIME types de módulos JS/CSS e nunca reescrever /assets/ ou /images/ para index.html
                const safeHtaccess = `<IfModule mod_mime.c>
  AddType text/javascript .js .mjs
  AddType text/css .css
  AddType image/svg+xml .svg
  AddType image/webp .webp
</IfModule>

<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /
  RewriteRule ^index\\.html$ - [L]
  RewriteCond %{REQUEST_URI} !^/(assets|images)/ [NC]
  RewriteCond %{REQUEST_URI} !\\.(js|mjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|mp4|webm|json|xml|txt|map)$ [NC]
  RewriteCond %{REQUEST_FILENAME} !-f
  RewriteCond %{REQUEST_FILENAME} !-d
  RewriteRule . /index.html [L]
</IfModule>

<IfModule mod_expires.c>
  ExpiresActive On
  ExpiresDefault "access plus 1 month"
  ExpiresByType text/html "access plus 0 seconds"
  ExpiresByType text/css "access plus 1 year"
  ExpiresByType text/javascript "access plus 1 year"
  ExpiresByType application/javascript "access plus 1 year"
  ExpiresByType image/webp "access plus 1 year"
  ExpiresByType image/png "access plus 1 year"
  ExpiresByType image/svg+xml "access plus 1 year"
</IfModule>

<IfModule mod_headers.c>
  Header always set X-Content-Type-Options "nosniff"
  Header always set X-Frame-Options "SAMEORIGIN"
  Header always set Referrer-Policy "strict-origin-when-cross-origin"
  <FilesMatch "\\.(js|mjs|css)$">
    Header set Cache-Control "public, max-age=31536000, immutable"
  </FilesMatch>
  <FilesMatch "\\.(html|xml|txt)$">
    Header set Cache-Control "public, max-age=0, must-revalidate"
  </FilesMatch>
</IfModule>
`;
                const existingHtaccessPath = path.join(tmpDir, ".htaccess");
                let preserveCustomHtaccess = false;
                if (fsSync.existsSync(existingHtaccessPath)) {
                  const currentHt = await fs.readFile(existingHtaccessPath, "utf8").catch(() => "");
                  if (currentHt.includes("api.php") || currentHt.includes("ProxyPass")) {
                    preserveCustomHtaccess = true;
                  }
                }
                if (!preserveCustomHtaccess) {
                  await fs.writeFile(existingHtaccessPath, safeHtaccess, "utf8");
                }

                // Remove/substitui referências residuais ao subdomínio provisório *.sitexpres.com.br em TODOS os arquivos de SEO (raiz + subpáginas)
                let metaSite = {};
                if (siteRes.rows[0].metadata) {
                  try {
                    metaSite = typeof siteRes.rows[0].metadata === "string"
                      ? JSON.parse(siteRes.rows[0].metadata)
                      : siteRes.rows[0].metadata;
                  } catch {}
                }
                const siteUrlClean = (siteRes.rows[0].site_url || "").replace(/^https?:\/\//i, "").replace(/\/.*$/, "").trim();
                const dominioAlvo = (
                  req.query.dominio ||
                  existeHosp.rows[0]?.dominio ||
                  metaSite?.custom_domain ||
                  metaSite?.seo_domain ||
                  (siteUrlClean && !siteUrlClean.toLowerCase().endsWith(".sitexpres.com.br") ? siteUrlClean : "")
                ).replace(/^https?:\/\//i, "").replace(/\/+$/, "").trim();

                const limparSeoDir = async (dir) => {
                  const entries = await fs.readdir(dir, { withFileTypes: true });
                  for (const entry of entries) {
                    if (entry.name === "assets" || entry.name === "images") continue;
                    const fullPath = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                      await limparSeoDir(fullPath);
                    } else if (entry.name.endsWith(".html") || entry.name === "robots.txt" || entry.name === "sitemap.xml") {
                      let content = await fs.readFile(fullPath, "utf8");
                      if (!/sitexpres\.com\.br/i.test(content)) continue;
                      if (dominioAlvo) {
                        content = content.replace(/https?:\/\/[a-z0-9-]+\.sitexpres\.com\.br/gi, `https://${dominioAlvo}`);
                        content = content.replace(/[a-z0-9-]+\.sitexpres\.com\.br/gi, dominioAlvo);
                      } else if (entry.name.endsWith(".html")) {
                        content = content
                          .replace(/<link[^>]+rel=["']canonical["'][^>]*sitexpres\.com\.br[^>]*>\s*/gi, "")
                          .replace(/<meta[^>]+property=["']og:url["'][^>]*sitexpres\.com\.br[^>]*>\s*/gi, "")
                          .replace(/https?:\/\/[a-z0-9-]+\.sitexpres\.com\.br(\/images\/[^"'\s<]+)/gi, "$1")
                          .replace(/"url"\s*:\s*"https?:\/\/[a-z0-9-]+\.sitexpres\.com\.br\/?"\s*,?\s*/gi, "")
                          .replace(/"logo"\s*:\s*"https?:\/\/[a-z0-9-]+\.sitexpres\.com\.br(\/[^"]+)"/gi, '"logo": "$1"');
                      }
                      await fs.writeFile(fullPath, content, "utf8");
                    }
                  }
                };
                await limparSeoDir(tmpDir);

                // Torna o index.html 100% autossuficiente (inline CSS + JS em Base64/Blob + imagens leves em Data URI)
                // Funciona em qualquer hospedagem, subpasta, localhost e até abrindo direto (file://), sem erros de MIME/CORS!
                if (!preserveCustomHtaccess) {
                  try {
                    await empacotarDiretorioAutossuficiente(tmpDir);
                  } catch (bundleErr) {
                    console.warn("⚠️ Aviso ao empacotar HTML autossuficiente:", bundleErr.message);
                  }
                }

                res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
                res.setHeader("Pragma", "no-cache");
                res.setHeader("Expires", "0");
                res.attachment(`${safeName}-hospedagem.zip`);
                const archive = getArchiverInstance();

                // Aguarda o envio completo do stream HTTP antes de limpar o tmpDir no finally!
                const streamFinished = new Promise((resolve, reject) => {
                  res.on("finish", resolve);
                  res.on("close", resolve);
                  archive.on("error", reject);
                });

                archive.pipe(res);

                // Empacota toda a árvore de diretórios (incluindo assets/ e images/)
                archive.directory(tmpDir, false);

                const readmeHospedagem = `ARQUIVOS PARA HOSPEDAGEM (DirectAdmin / cPanel / Hostinger / Apache / LiteSpeed)
================================================================================
⚠️ ATENÇÃO — PASSO OBRIGATÓRIO PARA NÃO QUEBRAR OS SCRIPTS (PASTA ASSETS/):
Envie o arquivo .ZIP FECHADO diretamente para dentro da pasta "public_html" e clique
em "Extract / Extrair" lá dentro do painel da hospedagem!
NÃO descompacte no seu computador para arrastar apenas os arquivos soltos pelo navegador,
pois o upload simples de arquivos ignora as subpastas obrigatórias "assets/" e "images/".

PASSO A PASSO:
1. Acesse o Gerenciador de Arquivos (File Manager) da sua hospedagem.
2. Abra a pasta "public_html" do seu domínio (e apague arquivos antigos se houver).
3. Clique em Upload, envie este arquivo .ZIP completo e clique em Extrair (Extract) na raiz da "public_html".
4. Certifique-se de que as pastas "assets/" e "images/" e o arquivo ".htaccess" estão diretamente dentro de "public_html/".
`;
                archive.append(readmeHospedagem, { name: "LEIA-ME-HOSPEDAGEM.txt" });

                await archive.finalize();
                await streamFinished;
                baixouDoDirectAdmin = true;
                clientFTP.close();
                break;
              }
            } catch (errHost) {
              console.warn(`⚠️ Tentativa FTP no host ${host} falhou:`, errHost.message);
            } finally {
              clientFTP.close();
            }
          }
        } catch (ftpErr) {
          console.warn("⚠️ Aviso ao sincronizar via FTP do DirectAdmin:", ftpErr.message);
        } finally {
          if (fsSync.existsSync(tmpDir)) {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
          }
        }

        if (baixouDoDirectAdmin) {
          return;
        }
      }

      // Fallback 1: se já existir o ZIP compilado em disco (uploads/zips/{id_projeto}.zip), envia direto!
      const idProj = siteRes.rows[0].id_projeto || id;
      const prebuiltZips = [
        path.join(process.cwd(), "uploads", "zips", `${idProj}.zip`),
        path.join(process.cwd(), "api", "uploads", "zips", `${idProj}.zip`)
      ];
      for (const zp of prebuiltZips) {
        if (fsSync.existsSync(zp)) {
          res.attachment(`${safeName}-hospedagem.zip`);
          return res.sendFile(zp);
        }
      }

      // Fallback 2: se não conseguir conectar ao FTP e não houver ZIP prévio, empacota o html_content sanitizado + imagens + .htaccess
      res.attachment(`${safeName}-hospedagem.zip`);
      const archive = getArchiverInstance();
      archive.pipe(res);

      const html = desatrelarHtmlSitexpress(html_content);
      const arquivosExtras = await coletarArquivosProjeto(id, html, null, pool, subdominio);

      archive.append(html, { name: "index.html" });

      // .htaccess para DirectAdmin / cPanel não dar erro 404 em rotas internas do React nem servir text/html em assets
      const htaccessContent = `<IfModule mod_mime.c>
  AddType text/javascript .js .mjs
  AddType text/css .css
</IfModule>

<IfModule mod_rewrite.c>
  RewriteEngine On
  RewriteBase /
  RewriteRule ^index\\.html$ - [L]
  RewriteCond %{REQUEST_URI} !^/(assets|images)/ [NC]
  RewriteCond %{REQUEST_URI} !\\.(js|mjs|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|eot|mp4|webm|json|xml|txt|map)$ [NC]
  RewriteCond %{REQUEST_FILENAME} !-f
  RewriteCond %{REQUEST_FILENAME} !-d
  RewriteRule . /index.html [L]
</IfModule>
`;
      archive.append(htaccessContent, { name: ".htaccess" });

      const readmeHospedagem = `ARQUIVOS PARA HOSPEDAGEM (DirectAdmin / cPanel / Apache / Nginx)
================================================================
1. Acesse o Gerenciador de Arquivos do DirectAdmin ou cPanel.
2. Abra a pasta "public_html" do seu domínio.
3. Envie este arquivo ZIP fechado e clique em Extrair (Extract) na raiz da "public_html".
4. Todas as imagens estão inclusas na pasta "images/".
5. Seu site estará funcionando imediatamente!
`;
      archive.append(readmeHospedagem, { name: "LEIA-ME-HOSPEDAGEM.txt" });

      if (Array.isArray(arquivosExtras)) {
        for (const arq of arquivosExtras) {
          if (arq.localPath) {
            archive.file(arq.localPath, { name: `images/${arq.remoteName}` });
          } else if (arq.buffer) {
            archive.append(arq.buffer, { name: `images/${arq.remoteName}` });
          }
        }
      }

      await archive.finalize();
      return;
    }

    // ─────────────────────────────────────────────────────────────
    // CASO 2: VPS / DOCKER (Projeto Completo / Código Fonte)
    // ─────────────────────────────────────────────────────────────
    res.attachment(`${safeName}-vps-docker.zip`);
    const archive = getArchiverInstance();
    archive.pipe(res);

    // Se for PROMAX (Fullstack Node.js + PostgreSQL)
    let isPromaxFiles = false;
    if (js_content) {
      try {
        const parsedFiles = JSON.parse(js_content);
        if (Array.isArray(parsedFiles) && parsedFiles.length > 0 && parsedFiles[0].path) {
          isPromaxFiles = true;
          for (const file of parsedFiles) {
            if (file.encoding === 'base64') {
              archive.append(Buffer.from(file.content, 'base64'), { name: file.path });
            } else {
              archive.append(file.content, { name: file.path });
            }
          }

          const readmePromax = `SISTEMA FULLSTACK PROMAX (NODE.JS + POSTGRESQL + DOCKER)
=========================================================
1. Extraia estes arquivos na sua VPS.
2. Certifique-se de ter Docker e Docker Compose instalados.
3. Execute:
   docker compose up -d --build
4. Sua aplicação estará rodando com banco de dados PostgreSQL integrado!
`;
          archive.append(readmePromax, { name: "LEIA-ME-VPS.txt" });
        }
      } catch (e) {}
    }

    // Se não for Promax (é um projeto React / Vite)
    if (!isPromaxFiles) {
      const templatePath = path.join(process.cwd(), "templates", "vite-base");
      if (fsSync.existsSync(templatePath)) {
        archive.directory(templatePath, false, (entry) => {
          if (entry.name.startsWith("node_modules") || entry.name.startsWith("dist")) {
            return false;
          }
          return entry;
        });
      }

      if (js_content && !js_content.startsWith("[")) {
        archive.append(js_content, { name: "src/App.jsx" });
      }

      // Dockerfile pronto para VPS
      const dockerfileContent = `# Estágio 1: Build da aplicação React Vite
FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install --legacy-peer-deps
COPY . .
RUN npm run build

# Estágio 2: Servidor Web Nginx ultra-leve
FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;
      archive.append(dockerfileContent, { name: "Dockerfile" });

      // docker-compose.yml pronto para VPS
      const composeContent = `version: '3.8'

services:
  site:
    build: .
    container_name: ${safeName}
    ports:
      - "80:80"
    restart: always
`;
      archive.append(composeContent, { name: "docker-compose.yml" });

      const readmeVps = `PROJETO REACT/VITE PARA VPS (DOCKER)
=====================================
COMO RODAR NA SUA VPS (VIA DOCKER):
1. Extraia este arquivo ZIP em qualquer pasta da sua VPS.
2. No terminal dentro da pasta, execute:
   docker compose up -d --build
3. O site estará no ar na porta 80!

COMO RODAR LOCALMENTE NO COMPUTADOR (DESENVOLVIMENTO):
1. Tenha o Node.js 18+ instalado.
2. Execute:
   npm install
   npm run dev
3. Acesse: http://localhost:5173
`;
      archive.append(readmeVps, { name: "LEIA-ME-VPS.txt" });

      const html = desatrelarHtmlSitexpress(html_content);
      const arquivosExtras = await coletarArquivosProjeto(id, html, null, pool, subdominio);
      if (Array.isArray(arquivosExtras)) {
        for (const arq of arquivosExtras) {
          if (arq.localPath) {
            archive.file(arq.localPath, { name: `public/images/${arq.remoteName}` });
          } else if (arq.buffer) {
            archive.append(arq.buffer, { name: `public/images/${arq.remoteName}` });
          }
        }
      }
    }

    await archive.finalize();

  } catch (err) {
    console.error("Erro no download:", err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, message: "Erro ao gerar arquivo para download" });
    }
  }
};
