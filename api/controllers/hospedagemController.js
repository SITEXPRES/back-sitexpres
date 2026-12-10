import axios from 'axios';
import crypto from 'crypto';
import pool from '../config/db.js';

import FormData from 'form-data';
import Client from 'ftp';
import fs from 'fs';
import path from 'path';
import https from 'https';
import { exec } from 'child_process';
import util from 'util';
const execPromise = util.promisify(exec);
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { deletarSubdominioDirectAdmin, enviarDiretorioSubdominio } from './integracao_directadmin.js';
import { desatrelarHtmlSitexpress, coletarArquivosProjeto } from '../utils/siteAssetHelper.js';
import { aplicarOtimizacoesDist, resolverIdentidadeSeo } from '../services/seoGenerator.js';

// Configurações do DirectAdmin
const DIRECTADMIN_CONFIG = {
    host: `https://${process.env.host_directadmin || 'srv3br.com.br'}:2222`,
    username: process.env.user_directamin || '',
    password: process.env.pass_directamin || '',
    creator: process.env.DIRECTADMIN_CREATOR || ''
};

/**
 * Gera um username válido baseado no nome
 * Remove acentos, espaços e caracteres especiais
 * @param {string} nome - Nome completo
 * @returns {string} Username válido
 */
const gerarUsername = (nome) => {
    if (!nome) return `user${Date.now()}`;

    let username = nome
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/g, '')
        .substring(0, 16);

    if (username.length < 3) {
        username = `user${Math.random().toString(36).substring(2, 8)}`;
    }

    return username;
};

/**
 * Gera uma senha segura aleatória
 * @param {string} nome - Nome do usuário
 * @param {string} email - Email do usuário
 * @returns {string} Senha gerada
 */
const gerarSenha = (nome, email) => {
    const baseString = `${nome}${email}${Date.now()}${Math.random()}`;
    const hash = crypto.createHash('sha256').update(baseString).digest('hex');

    const parte1 = hash.substring(0, 4);
    const parte2 = hash.substring(8, 12);
    const numero = Math.floor(Math.random() * 9999);

    const maiuscula = parte1.toUpperCase();
    const minuscula = parte2.toLowerCase();
    const especial = ['!', '@', '#', '$'][Math.floor(Math.random() * 4)];

    return `${maiuscula}${minuscula}${numero}${especial}`;
};

function normalizarUsername(texto) {
    return texto
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]/gi, '')
        .toLowerCase();
}

/**
 * Verifica se o username já existe no DirectAdmin
 * @param {string} username - Username para verificar
 * @returns {Promise<boolean>}
 */
const usernameExiste = async (username) => {
    try {
        const response = await axios.get(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_SHOW_USERS`,
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                timeout: 10000
            }
        );

        const usuarios = response.data.split('\n').filter(u => u.trim());
        return usuarios.includes(username);
    } catch (error) {
        console.error('Erro ao verificar username:', error);
        return false;
    }
};

/**
 * Gera um username único que não existe no DirectAdmin
 * @param {string} nomeBase - Nome base para gerar o username
 * @returns {Promise<string>}
 */
const gerarUsernameUnico = async (nomeBase) => {
    const base = normalizarUsername(nomeBase).substring(0, 12);

    let username = base;
    let contador = 1;

    while (await usernameExiste(username)) {
        const sufixo = String(contador).padStart(2, '0');
        username = `${base.substring(0, 14 - sufixo.length)}${sufixo}`;
        contador++;
    }

    return username;
};


/**
 * Compila o código React/Vite para a pasta dist para ser enviado à hospedagem
 */
async function compilarViteParaHospedagem(reactCode, id_projeto, dominio = '', dbClient = pool) {
    const templatePath = path.resolve(__dirname, '../templates/vite-base');
    const tmpBase = path.resolve(__dirname, '../tmp');
    if (!fs.existsSync(tmpBase)) {
        fs.mkdirSync(tmpBase, { recursive: true });
    }

    const tmpDirPath = path.join(tmpBase, `hospedagem_${id_projeto}_${Date.now()}`);
    await fs.promises.cp(templatePath, tmpDirPath, { recursive: true });

    const { siteName: sNome, domain: sDomain } = await resolverIdentidadeSeo(dbClient, id_projeto, reactCode, dominio);

    // Atualiza o <title> inicial do template antes do build
    try {
        const indexHtmlPath = path.join(tmpDirPath, 'index.html');
        if (fs.existsSync(indexHtmlPath) && sNome) {
            let indexHtmlContent = await fs.promises.readFile(indexHtmlPath, 'utf8');
            indexHtmlContent = indexHtmlContent.replace(/<title>.*?<\/title>/i, `<title>${sNome}</title>`);
            await fs.promises.writeFile(indexHtmlPath, indexHtmlContent, 'utf8');
        }
    } catch (errTitle) {
        console.warn('[HOSPEDAGEM] ⚠️ Aviso ao atualizar title no index.html:', errTitle.message);
    }

    const appPath = path.join(tmpDirPath, 'src', 'App.jsx');
    const sanitizedCode = reactCode.replace(/(["'])\.\/images\//g, '$1/images/');
    await fs.promises.writeFile(appPath, sanitizedCode, 'utf8');

    try {
        await execPromise('npx --no-install vite build', { cwd: tmpDirPath });
    } catch {
        await execPromise('npm run build', { cwd: tmpDirPath });
    }

    const distPath = path.join(tmpDirPath, 'dist');

    // Aplica SEO Técnico, canonical, OG, sitemap.xml e robots.txt já com o domínio próprio
    try {
        await aplicarOtimizacoesDist({ distPath, reactCode: sanitizedCode, siteName: sNome, domain: sDomain });
    } catch (seoErr) {
        console.warn('[HOSPEDAGEM] ⚠️ Aviso ao aplicar otimizações de SEO na hospedagem:', seoErr.message);
    }

    return { distPath, tmpDirPath };
}

/**
 * Habilita SSL, configura o link simbólico private_html e solicita Let's Encrypt no DirectAdmin
 */
async function configurarSslDirectAdmin(username, senha, dominio, email) {
    const host = `https://${process.env.host_directadmin || 'srv3br.com.br'}:2222`;
    try {
        // 1. Ativa SSL e symlink private_html -> public_html
        await axios.post(
            `${host}/CMD_API_DOMAIN`,
            new URLSearchParams({
                action: 'modify',
                domain: dominio,
                ssl: 'ON',
                force_ssl: 'yes',
                ubandwidth: 'unlimited',
                uquota: 'unlimited'
            }).toString(),
            {
                auth: { username, password: senha },
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                timeout: 30000
            }
        );

        await axios.post(
            `${host}/CMD_API_DOMAIN`,
            new URLSearchParams({
                action: 'private_html',
                domain: dominio,
                val: 'symlink'
            }).toString(),
            {
                auth: { username, password: senha },
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                timeout: 30000
            }
        );

        // 2. Solicita certificado Let's Encrypt gratuito
        await axios.post(
            `${host}/CMD_API_SSL`,
            new URLSearchParams({
                domain: dominio,
                action: 'save',
                type: 'create',
                request: 'letsencrypt',
                name: dominio,
                email: email || 'admin@sitexpres.com',
                keysize: '2048',
                le_select0: dominio,
                le_select1: `www.${dominio}`
            }).toString(),
            {
                auth: { username, password: senha },
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                httpsAgent: new https.Agent({ rejectUnauthorized: false }),
                timeout: 60000
            }
        );
        console.log(`[HOSPEDAGEM] ✅ SSL Let's Encrypt configurado com sucesso para ${dominio}`);
    } catch (sslErr) {
        console.warn(`[HOSPEDAGEM] ⚠️ Aviso ao configurar SSL automático para ${dominio}:`, sslErr.message);
    }
}

/**
 * Publica o site real na nova hospedagem (Vite React ou HTML Puro) e configura SSL
 */
async function publicarProjetoHospedagem(username, senha, dominio, id_projeto, client, email = '') {
    const existing = await client.query(
        `SELECT html_content, js_content FROM generated_sites 
         WHERE id_projeto = $1 
         ORDER BY created_at DESC LIMIT 1`,
        [id_projeto]
    );

    if (existing.rows.length === 0) {
        return { success: false, message: 'Nenhum site encontrado para upload' };
    }

    const jsContent = existing.rows[0].js_content;
    const trimmedJs = (jsContent || '').trim();
    const isPromaxJson = trimmedJs.startsWith('[') || trimmedJs.startsWith('{');
    const isVite = Boolean(
        jsContent &&
        jsContent.length > 100 &&
        !isPromaxJson &&
        !trimmedJs.toLowerCase().startsWith('<!doctype') &&
        !trimmedJs.toLowerCase().startsWith('<html')
    );

    let uploadSuccess = false;

    if (isVite) {
        let buildInfo = null;
        try {
            console.log(`[HOSPEDAGEM] ⚙️ Compilando projeto Vite para ${dominio}...`);
            buildInfo = await compilarViteParaHospedagem(jsContent, id_projeto, dominio, client);

            const arquivosExtras = await coletarArquivosProjeto(id_projeto, jsContent, null, client);
            if (arquivosExtras.length > 0) {
                const imagesDist = path.join(buildInfo.distPath, 'images');
                await fs.promises.mkdir(imagesDist, { recursive: true });
                for (const arq of arquivosExtras) {
                    if (arq.localPath && fs.existsSync(arq.localPath)) {
                        await fs.promises.copyFile(arq.localPath, path.join(imagesDist, arq.remoteName));
                    }
                }
            }

            console.log(`[HOSPEDAGEM] 📤 Enviando build Vite para ${dominio} via FTP...`);
            try {
                await enviarDiretorioSubdominio("srv3br.com.br", username, senha, dominio, buildInfo.distPath);
            } catch {
                await enviarDiretorioSubdominio("ftp.sitexpres.com.br", username, senha, dominio, buildInfo.distPath);
            }
            uploadSuccess = true;
        } catch (errBuild) {
            console.error(`[HOSPEDAGEM] ❌ Erro ao compilar/enviar build Vite:`, errBuild);
        } finally {
            if (buildInfo?.tmpDirPath) {
                await fs.promises.rm(buildInfo.tmpDirPath, { recursive: true, force: true }).catch(() => {});
            }
        }
    }

    if (!uploadSuccess && existing.rows[0].html_content) {
        const pureHtml = desatrelarHtmlSitexpress(existing.rows[0].html_content);
        const arquivosExtras = await coletarArquivosProjeto(id_projeto, pureHtml, null, client);
        const resUpload = await uploadIndexHtml(username, senha, dominio, pureHtml, arquivosExtras);
        uploadSuccess = resUpload.success;
    }

    // Configura SSL e symlink no DirectAdmin
    await configurarSslDirectAdmin(username, senha, dominio, email);

    // Atualiza site_url na tabela sites para apontar para o domínio próprio
    // e limpa site_name se ainda estiver com o prefixo automático "Site de <subdominio>"
    const dominioLimpoNome = dominio.replace(/^https?:\/\//i, '').replace(/^www\./i, '').split('.')[0];
    const novoNomeSugerido = dominioLimpoNome ? dominioLimpoNome.charAt(0).toUpperCase() + dominioLimpoNome.slice(1) : dominio;
    await client.query(
        `UPDATE sites
         SET site_url = $1,
             site_name = CASE WHEN site_name IS NULL OR site_name ILIKE 'Site de %' THEN $2 ELSE site_name END
         WHERE id_projeto = $3`,
        [`https://${dominio}`, novoNomeSugerido, id_projeto]
    );

    // Atualiza também o html_content no generated_sites para o novo domínio próprio
    try {
        const genSiteRes = await client.query(
            `SELECT id, html_content FROM generated_sites WHERE id_projeto = $1 ORDER BY created_at DESC LIMIT 1`,
            [id_projeto]
        );
        if (genSiteRes.rows.length > 0 && genSiteRes.rows[0].html_content) {
            const updatedHtml = genSiteRes.rows[0].html_content
                .replace(/data-src="https?:\/\/[^"]+"/g, `data-src="https://${dominio}"`)
                .replace(/const targetUrl = "https?:\/\/[^"]+";/g, `const targetUrl = "https://${dominio}";`);
            await client.query(
                `UPDATE generated_sites SET html_content = $1 WHERE id = $2`,
                [updatedHtml, genSiteRes.rows[0].id]
            );
        }
    } catch (updateHtmlErr) {
        console.error('Erro ao atualizar html_content para o domínio próprio:', updateHtmlErr.message);
    }

    return { success: uploadSuccess };
}

/**
 * Cria uma nova conta de hospedagem no DirectAdmin
 * @param {Object} req - Request object
 * @param {Object} res - Response object
 */
export const creat_hospedagem = async (req, res) => {
    const client = await pool.connect();

    try {
        const {
            dominio,
            nome,
            email,
            bandwidth,
            quota,
            ip,
            id_projeto,
            id_user

        } = req.body;

        console.log('📥 Dados recebidos:', { dominio, nome, email });

        // Validação dos campos obrigatórios
        if (!dominio) {
            return res.status(400).json({
                success: false,
                message: 'Domínio é obrigatório'
            });
        }

        if (!nome) {
            return res.status(400).json({
                success: false,
                message: 'Nome é obrigatório'
            });
        }

        if (!email) {
            return res.status(400).json({
                success: false,
                message: 'Email é obrigatório'
            });
        }

        // Gera username único e senha
        const sufixo = Math.floor(Math.random() * 999) + 1;
        const username = `${await gerarUsernameUnico(nome)}${sufixo}`;
        const senha = gerarSenha(nome, email);

        console.log('🔑 Credenciais geradas:', { username, senha: '***' });

        const pacote = process.env.DIRECTADMIN_PACK;

        console.log('📦 Configuração DirectAdmin:', {
            host: DIRECTADMIN_CONFIG.host,
            user: DIRECTADMIN_CONFIG.username,
            pacote: pacote || 'packagesitexpress'
        });

        // Preparar dados para a API do DirectAdmin
        const params = new URLSearchParams({
            action: 'create',
            add: 'Submit',
            username: username,
            email: email,
            passwd: senha,
            passwd2: senha,
            domain: dominio,
            package: pacote || 'packagesitexpress',
            ip: '143.208.8.36',
            notify: 'no',
            send_email: 'no'
        });

        // Se não usar pacote, definir limites manualmente
        if (!pacote) {
            params.append('bandwidth', bandwidth || 'unlimited');
            params.append('quota', quota || 'unlimited');
            params.append('vdomains', 'unlimited');
            params.append('nsubdomains', 'unlimited');
            params.append('nemails', 'unlimited');
            params.append('nemailf', 'unlimited');
            params.append('nemailml', 'unlimited');
            params.append('nemailr', 'unlimited');
            params.append('mysql', 'unlimited');
            params.append('domainptr', 'unlimited');
            params.append('ftp', 'unlimited');
        }

        // Fazer requisição para a API do DirectAdmin
        const response = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_ACCOUNT_USER`,
            params.toString(),
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                timeout: 30000
            }
        );

        // Log para debug
        console.log('📡 Resposta DirectAdmin:', response.data);
        console.log('📡 Tipo da resposta:', typeof response.data);
        console.log('📡 Status:', response.status);

        // Verificar se a conta foi criada com sucesso
        const respostaString = typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
        const sucesso = response.data.error === '0' ||
            response.data.error === 0 ||
            respostaString.includes('Account Created') ||
            respostaString.includes('User Created') ||
            response.status === 200;

        if (sucesso) {
            console.log('✅ Conta criada com sucesso, iniciando upload do site...');

            // Publicar o site real (Vite React ou HTML) e configurar SSL
            let uploadStatus = { success: false, message: '' };
            try {
                uploadStatus = await publicarProjetoHospedagem(username, senha, dominio, id_projeto, client, email);
            } catch (upErr) {
                console.error('❌ Erro no upload/publicação do site na hospedagem:', upErr);
                uploadStatus = { success: false, message: upErr.message };
            }

            // Salvar informações no banco de dados PostgreSQL
            await client.query('BEGIN');

            try {
                const insertQuery = `
          INSERT INTO hospedagens 
          (dominio, username, senha, email, nome, pacote, bandwidth, quota, ip, criado_em, id_projeto, id_user, site_uploaded)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10, $11, $12)
        `;

                await client.query(insertQuery, [
                    dominio,
                    username,
                    senha,
                    email,
                    nome,
                    pacote || 'packagesitexpress',
                    bandwidth || 'unlimited',
                    quota || 'unlimited',
                    ip || '143.208.8.36',
                    id_projeto,
                    id_user,
                    uploadStatus.success
                ]);

                await client.query('COMMIT');

                return res.status(201).json({
                    success: true,
                    message: 'Hospedagem criada com sucesso',
                    data: {
                        dominio,
                        username,
                        senha,
                        email,
                        nome,
                        painel: `${DIRECTADMIN_CONFIG.host}`,
                        criado_em: new Date().toISOString(),
                        site_url: `http://${dominio}`,
                        upload: uploadStatus
                    }
                });

            } catch (dbError) {
                await client.query('ROLLBACK');
                console.error('Erro ao salvar no banco:', dbError);

                return res.status(201).json({
                    success: true,
                    message: 'Hospedagem criada com sucesso (erro ao salvar no banco)',
                    warning: 'Dados não foram salvos no banco de dados',
                    error: dbError,
                    data: {
                        dominio,
                        username,
                        senha,
                        email,
                        nome,
                        painel: `${DIRECTADMIN_CONFIG.host}`,
                        criado_em: new Date().toISOString(),
                        site_url: `http://${dominio}`,
                        upload: uploadStatus
                    }
                });
            }

        } else {
            console.error('❌ Erro na criação:', response.data);

            return res.status(400).json({
                success: false,
                message: 'Erro ao criar hospedagem no DirectAdmin',
                error: response.data.text || response.data.details || response.data.error || respostaString,
                debug: {
                    responseData: response.data,
                    responseType: typeof response.data,
                    status: response.status
                }
            });
        }

    } catch (error) {
        console.error('❌ Erro ao criar hospedagem:', error.message);
        console.error('❌ Stack:', error.stack);

        if (error.response) {
            console.error('❌ Response data:', error.response.data);
            console.error('❌ Response status:', error.response.status);

            return res.status(error.response.status).json({
                success: false,
                message: 'Erro na comunicação com DirectAdmin',
                error: error.response.data || error.message,
                details: {
                    status: error.response.status,
                    data: error.response.data
                }
            });
        }

        if (error.code === 'ECONNREFUSED') {
            return res.status(503).json({
                success: false,
                message: 'Não foi possível conectar ao servidor DirectAdmin'
            });
        }

        if (error.code === 'ETIMEDOUT') {
            return res.status(504).json({
                success: false,
                message: 'Timeout ao conectar com DirectAdmin'
            });
        }

        return res.status(500).json({
            success: false,
            message: 'Erro interno ao criar hospedagem',
            error: error.message
        });
    } finally {
        client.release();
    }
};


export const createHospedagem_funcao = async ({
    dominio,
    nome,
    email,
    bandwidth,
    quota,
    ip,
    id_projeto,
    id_user
}) => {
    const client = await pool.connect();

    try {
        // ======================
        // Validações
        // ======================
        if (!dominio) {
            return { success: false, message: 'Domínio é obrigatório' };
        }

        if (!nome) {
            return { success: false, message: 'Nome é obrigatório' };
        }

        if (!email) {
            return { success: false, message: 'Email é obrigatório' };
        }

        // ======================
        // Geração de credenciais
        // ======================
        const sufixo = Math.floor(Math.random() * 999) + 1;
        const username = `${await gerarUsernameUnico(nome)}${sufixo}`;
        const senha = gerarSenha(nome, email);

        const pacote = process.env.DIRECTADMIN_PACK;

        // ======================
        // Parâmetros DirectAdmin
        // ======================
        const params = new URLSearchParams({
            action: 'create',
            add: 'Submit',
            username,
            email,
            passwd: senha,
            passwd2: senha,
            domain: dominio,
            package: pacote || 'packagesitexpress',
            ip: ip || '143.208.8.36',
            notify: 'no',
            send_email: 'no'
        });

        if (!pacote) {
            params.append('bandwidth', bandwidth || 'unlimited');
            params.append('quota', quota || 'unlimited');
            params.append('vdomains', 'unlimited');
            params.append('nsubdomains', 'unlimited');
            params.append('nemails', 'unlimited');
            params.append('mysql', 'unlimited');
            params.append('ftp', 'unlimited');
        }

        // ======================
        // Criação da conta
        // ======================
        const response = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_ACCOUNT_USER`,
            params.toString(),
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 30000
            }
        );

        const respostaString =
            typeof response.data === 'string'
                ? response.data
                : JSON.stringify(response.data);

        const sucesso =
            response.data?.error === '0' ||
            response.data?.error === 0 ||
            respostaString.includes('Account Created') ||
            response.status === 200;

        if (!sucesso) {
            return {
                success: false,
                message: 'Erro ao criar hospedagem no DirectAdmin',
                error: respostaString
            };
        }

        // ======================
        // Publicar o site real (Vite React ou HTML) e configurar SSL
        // ======================
        let uploadStatus = { success: false };
        try {
            uploadStatus = await publicarProjetoHospedagem(username, senha, dominio, id_projeto, client, email);
        } catch (upErr) {
            console.error('❌ Erro no upload/publicação do site na hospedagem (função):', upErr);
            uploadStatus = { success: false, message: upErr.message };
        }

        // ======================
        // Salvar no banco
        // ======================
        await client.query('BEGIN');

        await client.query(
            `
            INSERT INTO hospedagens
            (dominio, username, senha, email, nome, pacote, bandwidth, quota, ip, criado_em, id_projeto, id_user, site_uploaded)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW(),$10,$11,$12)
            `,
            [
                dominio,
                username,
                senha,
                email,
                nome,
                pacote || 'packagesitexpress',
                bandwidth || 'unlimited',
                quota || 'unlimited',
                ip || '143.208.8.36',
                id_projeto,
                id_user,
                uploadStatus.success
            ]
        );

        await client.query('COMMIT');

        // ======================
        // Retorno final
        // ======================
        return {
            success: true,
            message: 'Hospedagem criada com sucesso',
            data: {
                dominio,
                username,
                senha,
                email,
                nome,
                painel: DIRECTADMIN_CONFIG.host,
                site_url: `http://${dominio}`,
                upload: uploadStatus
            }
        };

    } catch (error) {
        await client.query('ROLLBACK');

        return {
            success: false,
            message: 'Erro interno ao criar hospedagem',
            error: error.message
        };
    } finally {
        client.release();
    }
};



// Função para fazer upload do index.html via FTP ou API do DirectAdmin
async function uploadIndexHtml(username, senha, dominio, htmlContent, arquivosExtras = []) {
    try {
        // Método 1: Usando a API de File Manager do DirectAdmin
        const form = new FormData();

        // Criar um buffer com o conteúdo HTML
        const buffer = Buffer.from(htmlContent, 'utf-8');

        form.append('action', 'upload');
        form.append('path', '/domains/' + dominio + '/public_html');
        form.append('file', buffer, {
            filename: 'index.html',
            contentType: 'text/html'
        });

        const uploadResponse = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_FILE_MANAGER`,
            form,
            {
                auth: {
                    username: username,
                    password: senha
                },
                headers: {
                    ...form.getHeaders()
                },
                timeout: 30000
            }
        );

        console.log('✅ Upload concluído:', uploadResponse.data);

        // Upload de imagens/assets extras via API se existirem
        if (Array.isArray(arquivosExtras) && arquivosExtras.length > 0) {
            for (const arq of arquivosExtras) {
                try {
                    if (!arq || !arq.localPath || !fs.existsSync(arq.localPath)) continue;
                    const imgBuffer = fs.readFileSync(arq.localPath);
                    const imgForm = new FormData();
                    imgForm.append('action', 'upload');
                    imgForm.append('path', `/domains/${dominio}/public_html/images`);
                    imgForm.append('file', imgBuffer, {
                        filename: arq.remoteName || path.basename(arq.localPath),
                        contentType: 'application/octet-stream'
                    });
                    await axios.post(
                        `${DIRECTADMIN_CONFIG.host}/CMD_API_FILE_MANAGER`,
                        imgForm,
                        {
                            auth: { username, password: senha },
                            headers: imgForm.getHeaders(),
                            timeout: 30000
                        }
                    );
                    console.log(`✅ Asset enviado para hospedagem: images/${arq.remoteName}`);
                } catch (imgErr) {
                    console.warn(`⚠️ Aviso ao enviar asset ${arq.remoteName}: ${imgErr.message}`);
                }
            }
        }

        return {
            success: true,
            message: 'Arquivo index.html e assets enviados com sucesso',
            path: '/public_html/index.html'
        };

    } catch (error) {
        console.error('❌ Erro no upload via API:', error.message);

        // Tentar método alternativo via FTP
        try {
            return await uploadViaFTP(username, senha, dominio, htmlContent, arquivosExtras);
        } catch (ftpError) {
            throw new Error(`Falha no upload: ${error.message}`);
        }
    }
}

// Método alternativo via FTP
async function uploadViaFTP(username, senha, dominio, htmlContent, arquivosExtras = []) {
    return new Promise((resolve, reject) => {
        const ftpClient = new Client();

        ftpClient.on('ready', () => {
            console.log('🔌 Conectado ao FTP');

            const remotePath = `/domains/${dominio}/public_html/index.html`;
            const tmpFile = `/tmp/${username}_${Date.now()}_index.html`;

            // Criar arquivo temporário
            fs.writeFileSync(tmpFile, htmlContent);

            ftpClient.put(tmpFile, remotePath, (err) => {
                // Remover arquivo temporário
                try {
                    fs.unlinkSync(tmpFile);
                } catch (unlinkErr) {
                    console.error('Erro ao remover arquivo temporário:', unlinkErr);
                }

                ftpClient.end();

                if (err) {
                    console.error('❌ Erro no upload FTP:', err);
                    reject(new Error(`Erro no FTP: ${err.message}`));
                } else {
                    console.log('✅ Upload via FTP concluído');
                    resolve({
                        success: true,
                        message: 'Arquivo enviado via FTP',
                        path: '/public_html/index.html'
                    });
                }
            });
        });

        ftpClient.on('error', (err) => {
            console.error('❌ Erro de conexão FTP:', err);
            reject(new Error(`Erro de conexão FTP: ${err.message}`));
        });

        // Conectar ao servidor FTP
        const ftpHost = DIRECTADMIN_CONFIG.host
            .replace('http://', '')
            .replace('https://', '')
            .split(':')[0];

        ftpClient.connect({
            host: ftpHost,
            user: username,
            password: senha,
            port: 21
        });
    });
}
/**
 * Lista todas as contas de hospedagem
 */
export const listar_hospedagens = async (req, res) => {
    try {
        const response = await axios.get(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_SHOW_USERS`,
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                timeout: 10000
            }
        );

        return res.status(200).json({
            success: true,
            data: response.data
        });

    } catch (error) {
        console.error('Erro ao listar hospedagens:', error);
        return res.status(500).json({
            success: false,
            message: 'Erro ao listar hospedagens',
            error: error.message
        });
    }
};

/**
 * Suspende uma conta de hospedagem
 */
export const suspender_hospedagem = async (req, res) => {
    try {
        const { username } = req.body;

        if (!username) {
            return res.status(400).json({
                success: false,
                message: 'Nome de usuário é obrigatório'
            });
        }

        const params = new URLSearchParams({
            select0: username,
            suspend: 'Suspend'
        });

        const response = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_SELECT_USERS`,
            params.toString(),
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );

        return res.status(200).json({
            success: true,
            message: 'Hospedagem suspensa com sucesso',
            data: response.data
        });

    } catch (error) {
        console.error('Erro ao suspender hospedagem:', error);
        return res.status(500).json({
            success: false,
            message: 'Erro ao suspender hospedagem',
            error: error.message
        });
    }
};

/**
 * Deleta uma conta de hospedagem
 */
export const deletar_hospedagem = async (req, res) => {
    try {
        const { username } = req.body;

        if (!username) {
            return res.status(400).json({
                success: false,
                message: 'Nome de usuário é obrigatório'
            });
        }

        const params = new URLSearchParams({
            confirmed: 'Confirm',
            delete: 'yes',
            select0: username
        });

        const response = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_SELECT_USERS`,
            params.toString(),
            {
                auth: {
                    username: DIRECTADMIN_CONFIG.username,
                    password: DIRECTADMIN_CONFIG.password
                },
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                }
            }
        );

        return res.status(200).json({
            success: true,
            message: 'Hospedagem deletada com sucesso',
            data: response.data
        });

    } catch (error) {
        console.error('Erro ao deletar hospedagem:', error);
        return res.status(500).json({
            success: false,
            message: 'Erro ao deletar hospedagem',
            error: error.message
        });
    }
};



export const consult_db = async (req, res) => {
    const client = await pool.connect();

    try {
        // Pega os parâmetros de query string (GET), body (POST) ou params (URL path)
        const id_user = req.query.id_user || req.body.id_user || req.params.id_user;
        const id_projeto = req.query.id_projeto || req.body.id_projeto || req.params.id_projeto;

        // Validação dos parâmetros
        if (!id_user || !id_projeto) {
            return res.status(400).json({
                qtd: false,
                erro: 'Parâmetros id_user e id_projeto são obrigatórios'
            });
        }

        const result = await client.query(
            `SELECT * FROM public.hospedagens 
             WHERE id_user = $1 AND id_projeto = $2 
             ORDER BY id DESC 
             LIMIT 1`,
            [id_user, id_projeto]
        );

        // Verifica se encontrou resultados antes de acessar
        if (result.rows.length > 0) {
            return res.json({
                url: result.rows[0].dominio,
                user: result.rows[0].username,
                pass: result.rows[0].senha,
                qtd: true
            });
        } else {
            return res.json({
                url: null,
                user: null,
                pass: null,
                qtd: false
            });
        }

    } catch (error) {
        console.error('Erro ao consultar banco:', error);
        return res.status(500).json({
            qtd: false,
            erro: 'Erro ao consultar banco de dados'
        });
    } finally {
        client.release();
    }
};


export const removerSubdominio = async (subdominio, username, senha) => {
    try {
        console.log('🗑️ Removendo subdomínio:', subdominio);

        // Preparar dados para a API do DirectAdmin
        const params = new URLSearchParams({
            action: 'delete',
            delete: 'yes',
            contents: "yes",
            select0: subdominio
        });

        // Fazer requisição para a API do DirectAdmin
        const response = await axios.post(
            `${DIRECTADMIN_CONFIG.host}/CMD_API_SUBDOMAIN`,
            params.toString(),
            {
                auth: {
                    username: username,
                    password: senha
                },
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded'
                },
                timeout: 15000
            }
        );

        console.log('📡 Resposta DirectAdmin:', response.data);

        // Verificar se foi removido com sucesso
        const respostaString = typeof response.data === 'string'
            ? response.data
            : JSON.stringify(response.data);

        const sucesso = response.data.error === '0' ||
            response.data.error === 0 ||
            respostaString.includes('Subdomain Deleted') ||
            respostaString.includes('deleted') ||
            response.status === 200;

        if (sucesso) {
            console.log('✅ Subdomínio removido com sucesso');
            return {
                success: true,
                message: 'Subdomínio removido com sucesso',
                subdomain: subdominio
            };
        } else {
            console.error('❌ Erro ao remover subdomínio:', response.data);
            return {
                success: false,
                message: 'Erro ao remover subdomínio',
                error: response.data
            };
        }

    } catch (error) {
        console.error('❌ Erro ao remover subdomínio:', error.message);

        return {
            success: false,
            message: 'Erro ao comunicar com DirectAdmin',
            error: error.message
        };
    }
};
