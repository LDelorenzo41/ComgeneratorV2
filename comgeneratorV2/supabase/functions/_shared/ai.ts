// supabase/functions/_shared/ai.ts
// Résolution du modèle IA et appel à l'API — logique identique aux copies
// historiques des handlers (communication, reply…), factorisée.

export interface AIConfig {
  endpoint: string;
  headers: Record<string, string>;
  model: string;
  tokenParamName: string;
  supportsTemperature: boolean;
  isResponsesAPI: boolean;
  /** Le modèle consacre une partie du plafond de tokens à son raisonnement :
   *  les fonctions lui réservent un plafond plus haut (GPT-5 mini, GPT-6 Luna). */
  reasoning?: boolean;
  /** Niveau de raisonnement envoyé en Chat Completions (`reasoning_effort`),
   *  pour les modèles qui l'acceptent ; absent, le paramètre n'est pas envoyé. */
  reasoningEffort?: string;
}

// Modèle par défaut des quatre fonctions de communication (communication,
// reply, communication-brief, communication-revise) : GPT-6 Luna, en
// remplacement de gpt-4.1-mini, retiré par OpenAI le 14/01/2027.
// Retour arrière possible jusqu'au 13/01/2027 : passer à false, puis
// redéployer les quatre fonctions.
const DEFAUT_LUNA = true;

/** Erreur API IA, porteuse du statut HTTP amont. */
export class AIApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'AIApiError';
    this.status = status;
  }
}

/**
 * Résout la configuration API selon le choix de modèle de l'utilisateur.
 * Sans choix (cas de toutes les requêtes depuis le 08/11/2026) : GPT-6 Luna si
 * DEFAUT_LUNA vaut true, sinon `defaultModel` (gpt-4.1-mini, comportement
 * historique des fonctions de communication).
 */
export function resolveAIConfig(
  aiModel: string | undefined,
  openaiKey: string,
  mistralKey: string | undefined,
  defaultModel = 'gpt-4.1-mini'
): AIConfig {
  const defaultConfig: AIConfig = {
    endpoint: 'https://api.openai.com/v1/chat/completions',
    headers: {
      'Authorization': `Bearer ${openaiKey}`,
      'Content-Type': 'application/json'
    },
    model: defaultModel,
    tokenParamName: 'max_tokens',
    supportsTemperature: true,
    isResponsesAPI: false
  };

  // Modèle par défaut : GPT-6 Luna (DEFAUT_LUNA), sinon gpt-4.1-mini
  if (!aiModel || aiModel === 'default') {
    if (DEFAUT_LUNA) return resolveAIConfig('gpt-6-luna', openaiKey, mistralKey);
    return defaultConfig;
  }

  // GPT-5 mini (OpenAI) - utilise l'API Responses, pas Chat Completions
  if (aiModel === 'gpt-5-mini') {
    return {
      endpoint: 'https://api.openai.com/v1/responses',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json'
      },
      model: 'gpt-5-mini',
      tokenParamName: 'max_output_tokens',
      supportsTemperature: false,
      isResponsesAPI: true,
      reasoning: true
    };
  }

  // GPT-6 Luna : remplaçant officiel de gpt-4o-mini et gpt-4.1-mini, retirés par
  // OpenAI le 14/01/2027 ; modèle par défaut quand DEFAUT_LUNA vaut true.
  // Testé le 08/11/2026 (scripts/tester-modele.mjs) : Chat Completions, max_tokens
  // refusé au profit de max_completion_tokens, temperature non envoyée, une partie
  // du plafond consommée par le raisonnement (d'où reasoning: true).
  if (aiModel === 'gpt-6-luna') {
    return {
      endpoint: 'https://api.openai.com/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${openaiKey}`,
        'Content-Type': 'application/json'
      },
      model: 'gpt-6-luna',
      tokenParamName: 'max_completion_tokens',
      supportsTemperature: false,
      isResponsesAPI: false,
      reasoning: true,
      // Raisonnement désactivé, comme pour les appréciations et les synthèses.
      // Banc d'essai du 19/12/2026 (scripts/banc-communications.mjs, 2 × 15 cas) :
      // aucune alerte, +4 % de tokens et 2,7 s en moyenne contre 3,8 s pour
      // gpt-4.1-mini ; le niveau low n'apporte rien de visible et coûte 9 % de plus.
      // Au niveau par défaut, une génération longue consommait 2,5 fois plus de
      // tokens, donc de crédits (test du 08/11/2026).
      reasoningEffort: 'none'
    };
  }

  // Mistral Medium
  if (aiModel === 'mistral-medium') {
    if (!mistralKey) {
      throw new Error('MISTRAL_API_KEY non configurée');
    }
    return {
      endpoint: 'https://api.mistral.ai/v1/chat/completions',
      headers: {
        'Authorization': `Bearer ${mistralKey}`,
        'Content-Type': 'application/json'
      },
      model: 'mistral-medium-latest',
      tokenParamName: 'max_tokens',
      supportsTemperature: true,
      isResponsesAPI: false
    };
  }

  // Fallback : modèle par défaut si choix non reconnu
  console.warn(`Modèle non reconnu: ${aiModel}, utilisation du modèle par défaut`);
  if (DEFAUT_LUNA) return resolveAIConfig('gpt-6-luna', openaiKey, mistralKey);
  return defaultConfig;
}

export interface AIResult {
  content: string | null;
  usage: Record<string, unknown> | undefined;
}

/**
 * Appelle l'API IA et retourne le contenu + l'usage.
 * Lance une AIApiError (avec le statut HTTP amont) en cas d'échec.
 * opts.temperature : optionnelle, 0.7 par défaut (comportement historique) —
 * les tâches d'extraction structurée utilisent une valeur basse.
 * opts.jsonObject : force le mode JSON natif (response_format json_object,
 * pris en charge par OpenAI et Mistral en Chat Completions) — la réponse est
 * alors garantie syntaxiquement parseable. Le prompt DOIT mentionner « JSON ».
 */
export async function callAI(
  aiConfig: AIConfig,
  prompt: string,
  tokenLimit = 2000,
  logTag = 'ai',
  opts?: { temperature?: number; jsonObject?: boolean }
): Promise<AIResult> {
  let requestBody: Record<string, unknown>;

  if (aiConfig.isResponsesAPI) {
    // API Responses (GPT-5 mini) — le mode JSON y est géré par l'extraction
    // robuste côté appelant (format non forcé pour ne pas risquer un 400)
    requestBody = {
      model: aiConfig.model,
      input: prompt,
      [aiConfig.tokenParamName]: tokenLimit,
      text: {
        format: { type: "text" }
      },
      reasoning: {
        effort: "low"
      }
    };
  } else {
    // API Chat Completions (GPT-4.1-mini, GPT-6 Luna, Mistral)
    requestBody = {
      model: aiConfig.model,
      messages: [{ role: 'user', content: prompt }],
      ...(aiConfig.supportsTemperature && { temperature: opts?.temperature ?? 0.7 }),
      ...(aiConfig.reasoningEffort && { reasoning_effort: aiConfig.reasoningEffort }),
      ...(opts?.jsonObject && { response_format: { type: 'json_object' } }),
      [aiConfig.tokenParamName]: tokenLimit
    };
  }

  const response = await fetch(aiConfig.endpoint, {
    method: 'POST',
    headers: aiConfig.headers,
    body: JSON.stringify(requestBody)
  });

  if (!response.ok) {
    const errorText = await response.text();
    console.error(`[${logTag}] ${aiConfig.model} API error:`, errorText);
    throw new AIApiError(response.status, `API Error: ${response.status}`);
  }

  const aiData = await response.json();

  // Extraire le contenu selon le type d'API
  let content: string | null = null;

  if (aiConfig.isResponsesAPI) {
    // API Responses (GPT-5 mini)
    if (aiData?.output && Array.isArray(aiData.output)) {
      const messageItem = aiData.output.find((item: { type: string }) => item.type === 'message');
      if (messageItem?.content && Array.isArray(messageItem.content)) {
        const outputText = messageItem.content.find((c: { type: string }) => c.type === 'output_text');
        if (outputText?.text) {
          content = outputText.text;
        }
      }
    }
    if (!content && aiData?.output_text) {
      content = aiData.output_text;
    }
  } else {
    // API Chat Completions
    if (aiData?.choices?.[0]?.message?.content) {
      content = aiData.choices[0].message.content;
    } else if (aiData?.choices?.[0]?.text) {
      content = aiData.choices[0].text;
    }
  }

  return { content, usage: aiData.usage };
}

/**
 * Coût en tokens d'un appel : usage réel si disponible, sinon estimation
 * (~4 caractères par token, même règle que le guide utilisateur).
 */
export function computeTokenCost(
  usage: Record<string, unknown> | undefined,
  prompt: string,
  content: string
): number {
  const total = usage?.total_tokens;
  if (typeof total === 'number' && total > 0) {
    return total;
  }
  return Math.ceil((prompt.length + content.length) / 4);
}
