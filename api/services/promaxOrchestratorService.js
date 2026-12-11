import dotenv from "dotenv";
import fs from "fs/promises";
import { gerarAplicacaoPromax } from "./promaxService.js";
import { buildProjectContextSummary, saveProjectContext, loadProjectContext } from "./promaxContextService.js";
import { configurarProxySubdominio } from "../controllers/integracao_directadmin.js";

dotenv.config();

const VPS_HOST = process.env.VPS_DEPLOY_HOST || 'http://143.208.9.235:9001';
const VPS_TOKEN = process.env.VPS_DEPLOY_TOKEN || '@#token3226@#api';

/**
 * 1. Provisiona o Banco de Dados PostgreSQL na VPS
 */
export async function provisionDatabaseOnVPS(projectName, dbUser, dbPass) {
  console.log(`[MAESTRO] 🐘 Solicitando criação de Banco de Dados na VPS: ${projectName}...`);
  
  const res = await fetch(`${VPS_HOST}/api/v1/deploy/database`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${VPS_TOKEN}`
    },
    body: JSON.stringify({
      projectName,
      dbUser,
      dbPass
    })
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Falha ao provisionar Banco de Dados na VPS (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  console.log(`[MAESTRO] ✅ Banco de Dados criado na VPS! Container: ${data.container} | Porta Externa: ${data.externalPort}`);
  return data;
}

/**
 * 2. Faz o Deploy dos arquivos da Aplicação na VPS via JSON
 */
export async function deployAppOnVPS(name_app, tecnologia, files, env, port = null) {
  console.log(`[MAESTRO] 🚀 Solicitando subida do Container da Aplicação na VPS: ${name_app}... (porta alvo: ${port || 'automática'})`);
  
  const res = await fetch(`${VPS_HOST}/api/v1/deploy/app`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${VPS_TOKEN}`
    },
    body: JSON.stringify({
      name_app,
      tecnologia: tecnologia || 'node',
      files,
      env,
      port: port ? parseInt(port, 10) : undefined
    })
  });

  if (!res.ok) {
    const errorText = await res.text();
    throw new Error(`Falha ao fazer deploy da aplicação na VPS (${res.status}): ${errorText}`);
  }

  const data = await res.json();
  console.log(`[MAESTRO] ✅ Container da Aplicação online na VPS! Container: ${data.container} | Porta: ${data.port}`);
  return data;
}

/**
 * Busca arquivos existentes de uma aplicação no disco da VPS
 */
export async function fetchAppFilesFromVPS(name_app) {
  try {
    const res = await fetch(`${VPS_HOST}/api/v1/deploy/files?name_app=${encodeURIComponent(name_app)}`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${VPS_TOKEN}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      return data.files || [];
    }
  } catch (e) {
    console.warn(`[MAESTRO] ⚠️ Aviso ao buscar arquivos existentes na VPS:`, e.message);
  }
  return [];
}

/**
 * 3. O MAESTRO: Orquestração completa de ponta a ponta
 * @param {Object} params
 * @param {string} params.prompt - O pedido do usuário (ex: "Gere um CRM de vendas")
 * @param {string} params.id_projeto - ID único do projeto
 * @param {number|string} params.userId - ID do usuário
 * @param {boolean} [params.mockCode] - Permite passar código pré-gerado para teste rápido
 * @param {Object} [params.existingMetadata] - Metadados do projeto existente se for edição
 * @param {Array} [params.existingFiles] - Arquivos prévios do projeto se já salvos
 */
export async function executarFluxoPromax({ prompt, id_projeto, userId, mockCode = null, existingMetadata = null, existingFiles = null, uploadedFiles = [] }) {
  const startTime = Date.now();
  console.log(`\n================================================================`);
  console.log(`🎼 [MAESTRO] INICIANDO ORQUESTRAÇÃO PROMAX | Projeto: ${id_projeto} | Anexos: ${uploadedFiles.length}`);
  console.log(`================================================================\n`);

  // Define nome único e imutável do projeto
  const uniqueProjectName = existingMetadata?.projectName || `crm_${id_projeto || Math.floor(Math.random() * 1000)}`;

  // PASSO 0: Se for edição, monta o contexto com o código anterior e o .json/.md salvo
  let existingContext = null;
  let savedProjectContext = null;
  if (existingMetadata) {
    console.log(`[MAESTRO] 🔄 Identificado sistema Promax existente: ${uniqueProjectName}. Coletando código anterior...`);
    let vpsFiles = [];
    try {
      vpsFiles = await fetchAppFilesFromVPS(uniqueProjectName);
    } catch (e) {}

    savedProjectContext = await loadProjectContext(id_projeto);

    const baseRawFiles = (existingFiles && Array.isArray(existingFiles) && existingFiles.length > 0)
      ? existingFiles
      : vpsFiles;

    const indexJs = baseRawFiles.find(f => f.path === 'index.js')?.content
      || vpsFiles.find(f => f.path === 'index.js')?.content
      || null;

    const indexHtml = baseRawFiles.find(f => f.path === 'public/index.html')?.content
      || vpsFiles.find(f => f.path === 'public/index.html')?.content
      || null;

    existingContext = {
      projectName: uniqueProjectName,
      descricao: existingMetadata.descricao,
      database: existingMetadata.database,
      codigoAtual: indexJs,
      htmlAtual: indexHtml,
      rawFiles: baseRawFiles,
      contextMarkdown: savedProjectContext?.markdown || null
    };
    console.log(`[MAESTRO] 🔄 Contexto existente preparado (index.js: ${!!indexJs}, html: ${!!indexHtml}, contextCache: ${!!savedProjectContext})`);
  }

  // PASSO 1: Geração de Código pela IA (ou uso de mock para teste)
  let appData;
  if (mockCode) {
    console.log(`[MAESTRO] 🧪 Usando código fornecido (modo teste)...`);
    appData = mockCode;
  } else {
    console.log(`[MAESTRO] 🧠 Solicitando código à IA Claude (Modo: ${existingContext ? 'EDIÇÃO INCREMENTAL' : 'CRIAÇÃO INICIAL'})...`);
    appData = await gerarAplicacaoPromax(prompt, existingContext);
  }

  // Salva/atualiza o contexto leve do projeto em .json e .md para futuras consultas e edições
  const summaryToSave = buildProjectContextSummary({
    projectId: id_projeto,
    projectName: existingMetadata?.projectName || appData.name_app || uniqueProjectName,
    descricao: appData.descricao || existingMetadata?.descricao,
    database: existingMetadata?.database,
    files: appData.files || [],
    lastPrompt: prompt,
    previousContext: savedProjectContext,
  });
  const savedCtxFiles = await saveProjectContext(id_projeto, summaryToSave);
  if (savedCtxFiles) {
    console.log(`[MAESTRO] 💾 Contexto do projeto atualizado: ${savedCtxFiles.jsonPath} & .md`);
  }

  // Injeta imagens enviadas pelo usuário em public/images/ da aplicação
  if (uploadedFiles && uploadedFiles.length > 0) {
    if (!Array.isArray(appData.files)) appData.files = [];
    for (const f of uploadedFiles) {
      try {
        const fileBuf = await fs.readFile(f.path);
        appData.files.push({
          path: `public/images/${f.filename}`,
          content: fileBuf.toString('base64'),
          encoding: 'base64'
        });
        console.log(`[MAESTRO] 🖼️ Imagem anexada adicionada à VPS: public/images/${f.filename} (${f.originalname})`);
      } catch (readErr) {
        console.warn(`[MAESTRO] ⚠️ Erro ao preparar imagem para VPS:`, readErr.message);
      }
    }
  }

  const slugBase = appData.name_app
    ? appData.name_app.replace(/[^a-zA-Z0-9_-]/g, '_').toLowerCase().slice(0, 24).replace(/[_-]+$/, '')
    : '';
  const finalProjectName = existingMetadata?.projectName || (slugBase ? `${slugBase}_${id_projeto}` : uniqueProjectName);

  // PASSO 2: Provisionamento do Banco de Dados (ou reuso do banco existente)
  let dbResult;
  if (existingMetadata?.database) {
    console.log(`[MAESTRO] ♻️ Reutilizando banco de dados existente: ${existingMetadata.database.name}`);
    dbResult = {
      container: existingMetadata.containers?.db || `sitexpress-${finalProjectName}-db`,
      internalHost: existingMetadata.database?.internal_host || existingMetadata.containers?.db || `sitexpress-${finalProjectName}-db`,
      internalPort: 5432,
      externalPort: existingMetadata.database.port_externa || existingMetadata.database.porta_externa,
      dbUser: existingMetadata.database.user,
      dbPass: existingMetadata.database.password,
      dbName: existingMetadata.database.name
    };
  } else {
    const dbUser = `usr_${Math.floor(Math.random() * 9000 + 1000)}`;
    const dbPass = `pwd_${Math.random().toString(36).substring(2, 12)}`;
    dbResult = await provisionDatabaseOnVPS(finalProjectName, dbUser, dbPass);
  }

  // PASSO 3: Injeção de Variáveis de Ambiente (.env) para conexão interna
  const appEnv = {
    PORT: 3000,
    NODE_ENV: 'production',
    DB_HOST: dbResult.internalHost,
    DB_PORT: dbResult.internalPort || 5432,
    DB_USER: dbResult.dbUser,
    DB_PASS: dbResult.dbPass,
    DB_PASSWORD: dbResult.dbPass,
    DB_NAME: dbResult.dbName,
    DATABASE_URL: `postgres://${dbResult.dbUser}:${dbResult.dbPass}@${dbResult.internalHost}:${dbResult.internalPort || 5432}/${dbResult.dbName}`
  };

  // PASSO 4: Deploy da Aplicação no Docker (REUTILIZA A MESMA PORTA se for edição!)
  const existingPort = existingMetadata?.port || null;
  const appResult = await deployAppOnVPS(finalProjectName, appData.tecnologia || 'node', appData.files, appEnv, existingPort);

  // PASSO 4.5: Verificação ativa de saúde pós-deploy (evita container cair com exit code 1 e ficar fora do ar)
  let containerHealthy = false;
  const directCheckBase = `http://143.208.9.235:${appResult.port}`;
  for (let checkAttempt = 1; checkAttempt <= 10; checkAttempt++) {
    try {
      const healthRes = await fetch(`${directCheckBase}/api/health`, { signal: AbortSignal.timeout(2500) });
      if (healthRes.ok) {
        containerHealthy = true;
        console.log(`[MAESTRO] 🩺 Container saudável na porta ${appResult.port} (tentativa ${checkAttempt}/10).`);
        break;
      }
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1500));
  }

  if (!containerHealthy) {
    console.error(`[MAESTRO] 🚨 Container ${appResult.container} não respondeu em ${directCheckBase}/api/health!`);
    if (existingFiles && Array.isArray(existingFiles) && existingFiles.length > 0) {
      console.warn(`[MAESTRO] ♻️ Acionando ROLLBACK automático para a versão anterior funcional (${existingFiles.length} arquivos)...`);
      try {
        await deployAppOnVPS(finalProjectName, appData.tecnologia || 'node', existingFiles, appEnv, existingPort || appResult.port);
        console.log(`[MAESTRO] ✅ Rollback concluído! Sistema do cliente restaurado sem downtime definitivo.`);
      } catch (rbErr) {
        console.error(`[MAESTRO] ❌ Falha no rollback automático:`, rbErr.message);
      }
      const err = new Error(`A atualização falhou ao iniciar na VPS; o sistema foi restaurado automaticamente para a versão anterior.`);
      err.tokens_usados = appData.tokens_usados || 25000;
      throw err;
    }
  }

  // PASSO 5: Configuração de Subdomínio e Proxy Reverso no DirectAdmin
  let proxyResult = null;
  const subdominioLimpo = (existingMetadata?.subdominio)
    || (existingMetadata?.url_dominio ? existingMetadata.url_dominio.replace(/^https?:\/\//, '').replace(/\.sitexpres\.com\.br.*$/, '') : null)
    || (finalProjectName).replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 28);

  if (existingMetadata?.url_dominio && existingMetadata?.port === appResult.port) {
    console.log(`[MAESTRO] 🌐 Mantendo proxy existente no DirectAdmin: ${existingMetadata.url_dominio} -> porta ${appResult.port}`);
    proxyResult = { url: existingMetadata.url_dominio, subdominio: subdominioLimpo };
  } else {
    try {
      console.log(`[MAESTRO] 🌐 Configurando Proxy Reverso no DirectAdmin: ${subdominioLimpo}.sitexpres.com.br -> porta ${appResult.port}...`);
      proxyResult = await configurarProxySubdominio({
        subdominio: subdominioLimpo,
        portaVps: appResult.port,
        dominioPrincipal: 'sitexpres.com.br',
        ipVps: '143.208.9.235'
      });
    } catch (proxyError) {
      console.warn(`[MAESTRO] ⚠️ Falha na configuração do proxy DirectAdmin (a URL direta da VPS permanece funcional):`, proxyError.message);
    }
  }

  const durationSec = ((Date.now() - startTime) / 1000).toFixed(2);
  console.log(`\n================================================================`);
  console.log(`🎉 [MAESTRO] FLUXO PROMAX CONCLUÍDO COM SUCESSO EM ${durationSec}s!`);
  if (proxyResult?.url) {
    console.log(`🌐 Subdomínio Oficial: ${proxyResult.url}`);
  }
  console.log(`🌐 Acesso Direto VPS: http://143.208.9.235:${appResult.port}`);
  console.log(`================================================================\n`);

  return {
    success: true,
    tokens_usados: appData.tokens_usados || 25000,
    tempoTotalSegundos: durationSec,
    projectName: finalProjectName,
    url_dominio: proxyResult?.url || existingMetadata?.url_dominio || null,
    url_direta: `http://143.208.9.235:${appResult.port}`,
    port: appResult.port,
    container_app: appResult.container,
    container_db: dbResult.container,
    db: {
      host: '143.208.9.235',
      internal_host: dbResult.internalHost,
      port_externa: dbResult.externalPort,
      name: dbResult.dbName,
      user: dbResult.dbUser,
      password: dbResult.dbPass,
      internal_url: `postgres://${dbResult.dbUser}:${dbResult.dbPass}@${dbResult.internalHost}:${dbResult.internalPort || 5432}/${dbResult.dbName}`
    },
    descricao: appData.descricao || '',
    tecnologia: appData.tecnologia || 'Node.js 18 + Express + PostgreSQL 15 + Tailwind CSS',
    files: appData.files ? appData.files.map(f => f.path) : [],
    rawFiles: appData.files || []
  };
}
