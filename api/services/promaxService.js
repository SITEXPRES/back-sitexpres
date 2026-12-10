import Anthropic from "@anthropic-ai/sdk";
import dotenv from "dotenv";
import { PROMAX_SYSTEM_PROMPT, buildPromaxMessages } from "../prompts/promax_system_prompt.js";

dotenv.config();

const anthropic = new Anthropic({
  apiKey: process.env.CLAUDE_API_KEY || process.env.ANTHROPIC_API_KEY,
});

/**
 * Remove backticks ou marcações markdown para garantir JSON limpo
 */
function cleanJsonOutput(text) {
  let cleaned = text.trim();
  // Remove ```json no início e ``` no final
  if (cleaned.startsWith("```json")) {
    cleaned = cleaned.substring(7);
  } else if (cleaned.startsWith("```")) {
    cleaned = cleaned.substring(3);
  }
  if (cleaned.endsWith("```")) {
    cleaned = cleaned.substring(0, cleaned.length - 3);
  }
  return cleaned.trim();
}

/**
 * Tenta recuperar um JSON Promax truncado extraindo metadados e todos os objetos
 * completos do array "files".
 */
function recoverPartialPromaxJson(rawText) {
  const text = cleanJsonOutput(rawText);
  const nameMatch = text.match(/"name_app"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!nameMatch) return null;

  const techMatch = text.match(/"tecnologia"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const descMatch = text.match(/"descricao"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  const filesIdx = text.search(/"files"\s*:\s*\[/);
  if (filesIdx === -1) return null;

  const arrayStart = text.indexOf("[", filesIdx);
  const files = [];
  let i = arrayStart + 1;
  let inString = false;
  let escape = false;
  let depth = 0;
  let objStart = -1;

  for (; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) objStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && objStart !== -1) {
        try {
          const parsedObj = JSON.parse(text.slice(objStart, i + 1));
          if (parsedObj?.path && typeof parsedObj.content === "string") {
            files.push(parsedObj);
          }
        } catch (_) {}
        objStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }

  if (files.length === 0) return null;

  return {
    name_app: JSON.parse(`"${nameMatch[1]}"`),
    tecnologia: techMatch ? JSON.parse(`"${techMatch[1]}"`) : "node",
    descricao: descMatch ? JSON.parse(`"${descMatch[1]}"`) : "",
    files,
  };
}

function parsePromaxJson(rawContent) {
  const cleanedJson = cleanJsonOutput(rawContent);
  try {
    return JSON.parse(cleanedJson);
  } catch (firstErr) {
    const firstBrace = cleanedJson.indexOf("{");
    const lastBrace = cleanedJson.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(cleanedJson.slice(firstBrace, lastBrace + 1));
      } catch (_) {}
    }

    const recovered = recoverPartialPromaxJson(cleanedJson);
    if (recovered) {
      console.warn(`[PROMAX_AI] ⚠️ JSON truncado recuperado parcialmente (${recovered.files.length} arquivos completos).`);
      return recovered;
    }

    throw firstErr;
  }
}

async function streamClaudeResponse({ model, maxTokens, messages, useThinking }) {
  const params = {
    model,
    max_tokens: maxTokens,
    system: PROMAX_SYSTEM_PROMPT,
    messages,
  };
  if (useThinking) {
    params.thinking = { type: "between_tools" };
  }

  const stream = anthropic.messages.stream(params);
  let text = "";
  for await (const chunk of stream) {
    if (chunk.type === "content_block_delta" && chunk.delta?.text) {
      text += chunk.delta.text;
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;
  let stopReason = null;
  try {
    const finalMessage = await stream.finalMessage();
    stopReason = finalMessage?.stop_reason || null;
    const u = finalMessage?.usage || {};
    inputTokens = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
    outputTokens = u.output_tokens || 0;
  } catch (uErr) {
    console.warn("[PROMAX_AI] ⚠️ Aviso ao ler usage do stream:", uErr.message);
  }

  return { text, inputTokens, outputTokens, stopReason };
}

/**
 * Gera a aplicação completa no formato Promax utilizando a IA Claude
 * @param {string} userPrompt - Pedido do usuário (ex: "Gere um CRM para imobiliária")
 * @returns {Promise<Object>} - Objeto contendo name_app, tecnologia, files, etc.
 */
export async function gerarAplicacaoPromax(userPrompt, existingContext = null) {
  const model = process.env.PROMAX_CLAUDE_MODEL || "claude-sonnet-5-5";
  const maxTokens = parseInt(process.env.PROMAX_MAX_TOKENS || "64000", 10);
  console.log(`[PROMAX_AI] 🧠 Solicitando geração de aplicação para Claude (${model} | max_tokens=${maxTokens})...`);
  console.log(`[PROMAX_AI] 📝 Prompt do usuário: "${userPrompt}"`);
  if (existingContext) {
    console.log(`[PROMAX_AI] 🔄 Modo Edição Incremental ativo para o projeto: ${existingContext.projectName}`);
  }

  const baseMessages = buildPromaxMessages(userPrompt, existingContext);
  const firstPass = await streamClaudeResponse({
    model,
    maxTokens,
    messages: baseMessages,
    useThinking: true,
  });

  let rawContent = firstPass.text;
  let totalInput = firstPass.inputTokens;
  let totalOutput = firstPass.outputTokens;

  // Se atingiu o limite de tokens, continua exatamente do ponto de parada via assistant prefill
  if (firstPass.stopReason === "max_tokens" && rawContent.trimEnd().length > 0) {
    console.warn(`[PROMAX_AI] ⚠️ Resposta atingiu max_tokens (${totalOutput}). Solicitando continuação...`);
    const continuation = await streamClaudeResponse({
      model,
      maxTokens,
      messages: [
        ...baseMessages,
        { role: "assistant", content: rawContent.trimEnd() },
      ],
      useThinking: false,
    });
    rawContent = rawContent.trimEnd() + continuation.text;
    totalInput += continuation.inputTokens;
    totalOutput += continuation.outputTokens;
  }

  console.log(`[PROMAX_AI] 📥 Resposta recebida da IA (${rawContent.length} chars). Validando JSON...`);

  const totalTokens = (totalInput + totalOutput) > 0 ? (totalInput + totalOutput) : 25000;
  console.log(`[PROMAX_AI] 📊 Tokens utilizados: input=${totalInput} output=${totalOutput} total=${totalTokens}`);

  try {
    const appData = parsePromaxJson(rawContent);

    if (!appData.name_app || !Array.isArray(appData.files)) {
      throw new Error("Estrutura do JSON inválida (faltam name_app ou files)");
    }

    appData.tokens_usados = totalTokens;
    console.log(`[PROMAX_AI] ✅ Aplicação gerada com sucesso: ${appData.name_app} (${appData.files.length} arquivos | ${totalTokens} tokens)`);
    return appData;
  } catch (parseError) {
    console.error("[PROMAX_AI] ❌ Erro ao parsear JSON retornado pela IA:", parseError.message);
    console.error("[PROMAX_AI] Snippet do texto retornado:", rawContent.slice(0, 500));
    throw new Error(`Falha no parse do código gerado pela IA: ${parseError.message}`);
  }
}
