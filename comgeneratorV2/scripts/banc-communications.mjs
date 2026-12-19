#!/usr/bin/env node
// scripts/banc-communications.mjs
//
// Banc d'essai des quatre fonctions de communication (communication, reply,
// communication-brief, communication-revise) : exécute les vraies Edge
// Functions (version d'un commit git ET copie de travail), Supabase simulé,
// appels à l'IA réels, sur des cas types. Sert à valider un modèle ou un
// prompt AVANT déploiement (exemple : bascule vers GPT-6 Luna, décembre 2026).
//
//   node scripts/banc-communications.mjs [--efforts low] [--essais 1]
//        [--reference origin/main] [--fonctions communication,reply]
//        [--cas fichier.json]
//
// - Variantes essayées sur chaque cas, sans choix de modèle (comme le site) :
//     « déployé » : fonctions du commit de référence (ce qui tourne en production
//       si la référence est bien la version déployée) ;
//     « modifié » : fonctions de la copie de travail ;
//     « modifié, raisonnement X » : idem, avec le niveau de raisonnement envoyé
//       à GPT-6 Luna remplacé au vol par X (--efforts, liste séparée par des
//       virgules, vide pour aucune) ; le code n'est pas modifié pour autant.
// - Mesures : statut HTTP, durée, tokens (dont raisonnement), crédits débités,
//   modèle et paramètres réellement envoyés, réponse tronquée.
// - Contrôles : réponse vide ou tronquée, ligne « Objet : », signature reprise,
//   faits attendus et formules interdites (expressions régulières du cas,
//   « attendus » et « interdits »), valeurs déduites par
//   l'analyse du brouillon, longueur de la retouche « Plus court ». Les crédits
//   sont comparés à la fourchette du cas, tirée des estimations de l'aide
//   (src/help/tutorials/communication.md).
// - Clé OpenAI : variable OPENAI_API_KEY. Dans une session Claude Code cloud,
//   la clé est injectée par le proxy : lancer avec NODE_USE_ENV_PROXY=1, sans clé.
// - Cas fictifs, sans donnée d'élève réelle. Rapport écrit dans le dossier
//   temporaire du système (chemin affiché à la fin), hors du dépôt.
// Coût : quelques centimes par passage.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ICI = dirname(fileURLToPath(import.meta.url));
const APP = join(ICI, '..');
const FN = join(APP, 'supabase/functions');
const esbuild = createRequire(join(APP, 'package.json'))('esbuild');
const TMP = join(tmpdir(), 'banc-communications');
mkdirSync(TMP, { recursive: true });

const arg = (nom, defaut) => {
  const i = process.argv.indexOf(`--${nom}`);
  return i > 0 ? process.argv[i + 1] ?? '' : defaut;
};
const EFFORTS = arg('efforts', 'low').split(',').map((e) => e.trim()).filter(Boolean);
const ESSAIS = Number(arg('essais', '1'));
const REFERENCE = arg('reference', 'origin/main');
const FONCTIONS = arg('fonctions', 'communication,reply,communication-brief,communication-revise').split(',');
const CAS = JSON.parse(readFileSync(arg('cas', join(ICI, 'banc-communications-cas.json')), 'utf8'))
  .filter((c) => FONCTIONS.includes(c.fonction));
const CLE = process.env.OPENAI_API_KEY || 'proxy-injected';
const PARTAGES = ['_shared/ai.ts', '_shared/auth.ts', '_shared/credits.ts', '_shared/http.ts'];

// --- Charger une fonction d'une version donnée, en capturant son handler
const racine = execFileSync('git', ['-C', APP, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const relatif = relative(racine, FN).split(sep).join('/');
function source(version, fonction) {
  if (version === 'copie') return join(FN, fonction, 'index.ts');
  const dir = join(TMP, `src-${version.replace(/[^a-zA-Z0-9]/g, '_')}`);
  for (const f of [`${fonction}/index.ts`, ...PARTAGES]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), execFileSync('git', ['-C', racine, 'show', `${version}:${relatif}/${f}`], { maxBuffer: 1e8 }));
  }
  return join(dir, fonction, 'index.ts');
}
async function chargerHandler(version, fonction) {
  const sortie = join(TMP, `${fonction}-${version.replace(/[^a-zA-Z0-9]/g, '_')}.mjs`);
  esbuild.buildSync({ entryPoints: [source(version, fonction)], bundle: true, platform: 'node', format: 'esm', outfile: sortie, logLevel: 'error' });
  let handler;
  const env = { SUPABASE_URL: 'https://supabase.banc', SUPABASE_SERVICE_ROLE_KEY: 'banc', OPENAI_API_KEY: CLE, MISTRAL_API_KEY: process.env.MISTRAL_API_KEY || 'absente' };
  globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
  await import(`${pathToFileURL(sortie).href}?v=${Date.now()}`);
  return handler;
}

// --- fetch : Supabase simulé, appels à l'IA réels
const vraiFetch = globalThis.fetch;
let mesure = {};          // ce que l'appel en cours a envoyé et reçu
let forcerEffort = null;  // niveau de raisonnement imposé à GPT-6 Luna
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (u.startsWith('https://supabase.banc/auth/v1/user')) return json({ id: '00000000-0000-4000-8000-000000000001' });
  if (u.includes('/rest/v1/profiles')) return json([{ tokens: 100000 }]);
  if (u.includes('/rest/v1/credit_ledger')) return json([]);
  if (u.includes('/rest/v1/rpc/consume_credits')) {
    mesure.credits = JSON.parse(init.body || '{}').p_amount ?? null;
    return json(99000);
  }
  if (u.startsWith('https://supabase.banc')) return new Response('{}', { status: 404 });
  let corps = JSON.parse(init.body || '{}');
  if (forcerEffort && corps.model === 'gpt-6-luna') {
    corps = { ...corps, reasoning_effort: forcerEffort };
    init = { ...init, body: JSON.stringify(corps) };
  }
  mesure.requete = corps;
  const rep = await vraiFetch(u, init);
  const texte = await rep.text();
  mesure.statutIA = rep.status;
  if (!rep.ok) mesure.erreurIA = texte.slice(0, 300);
  try {
    const d = JSON.parse(texte);
    mesure.usage = d.usage ?? null;
    mesure.fin = d.choices?.[0]?.finish_reason ?? null;
  } catch { /* réponse non JSON */ }
  return new Response(texte, { status: rep.status, headers: { 'Content-Type': 'application/json' } });
};

// --- Contrôles automatiques
const texteProduit = (cas, res) => (cas.fonction === 'communication-brief' ? res.contenu : res.content) || '';
// Typographie française des modèles : apostrophe courbe, espaces insécables
// (« d’EPS », « 17 h », « 8 € ») ; ramenées aux caractères simples des cas.
const normaliser = (t) => String(t ?? '').replace(/[’‘]/g, "'").replace(/[\u00a0\u202f]/g, ' ');
function controles(cas, res, m) {
  const a = [];
  const texte = normaliser(texteProduit(cas, res));
  if (m.statut !== 200) a.push(`HTTP ${m.statut}${res.error ? ` (${res.error})` : ''}`);
  if (m.statut === 200 && !texte) a.push('réponse vide');
  if (m.fin === 'length') a.push('réponse tronquée (plafond de tokens atteint)');
  if (!texte) return a;
  if (cas.objet && !/^\s*Objet\s*:/i.test(texte)) a.push('pas de ligne « Objet : » en tête');
  const signature = cas.signature ?? cas.entree.signature;
  if (signature) {
    for (const ligne of signature.split('\n').map((l) => l.trim()).filter(Boolean)) {
      if (!texte.includes(ligne)) a.push(`signature non reprise : « ${ligne} »`);
    }
  }
  if (cas.fonction === 'communication-revise') {
    const original = cas.entree.texte;
    if (cas.entree.kind === 'shorter' && texte.length > original.length * 0.85) {
      a.push(`pas assez raccourci (${texte.length} caractères contre ${original.length})`);
    }
    if (/^\s*Objet\s*:/i.test(original) && !/^\s*Objet\s*:/i.test(texte)) a.push('ligne « Objet : » perdue');
  }
  if (cas.fonction === 'communication-brief') {
    if (cas.destinataire && res.destinataire !== cas.destinataire) a.push(`destinataire « ${res.destinataire} » au lieu de « ${cas.destinataire} »`);
    if (cas.pointDeVue !== undefined && res.pointDeVue !== cas.pointDeVue) a.push(`point de vue « ${res.pointDeVue} » au lieu de « ${cas.pointDeVue} »`);
    for (const motif of cas.manquesAttendus || []) {
      if (!new RegExp(motif, 'i').test(normaliser((res.manques || []).join(' ')))) a.push(`manque non signalé : ${motif}`);
    }
  }
  for (const motif of cas.attendus || []) if (!new RegExp(motif, 'i').test(texte)) a.push(`attendu absent : ${motif}`);
  for (const motif of cas.interdits || []) if (new RegExp(motif, 'i').test(texte)) a.push(`interdit présent : ${motif}`);
  return a;
}

// --- Paramètres réellement envoyés à l'IA, en abrégé
function parametres(req) {
  if (!req) return '';
  const p = [];
  for (const cle of ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'temperature', 'reasoning_effort']) {
    if (req[cle] !== undefined) p.push(`${cle} ${req[cle]}`);
  }
  if (req.response_format) p.push(`format ${req.response_format.type}`);
  return p.join(', ');
}
const citation = (t) => String(t).trim().split('\n').map((l) => `> ${l}`).join('\n');

// --- Variantes
let refCourte = REFERENCE;
try {
  refCourte = `${REFERENCE}, ${execFileSync('git', ['-C', racine, 'rev-parse', '--short', REFERENCE], { encoding: 'utf8' }).trim()}`;
} catch {
  console.error(`Référence introuvable : ${REFERENCE}. Lancer d'abord « git fetch origin main », ou passer --reference <commit>.`);
  process.exit(1);
}
const variantes = [
  { label: `déployé (${refCourte})`, version: REFERENCE },
  { label: 'modifié (copie de travail)', version: 'copie' },
  ...EFFORTS.map((e) => ({ label: `modifié, raisonnement ${e}`, version: 'copie', effort: e })),
];
const handlers = {};
for (const f of new Set(CAS.map((c) => c.fonction))) {
  for (const v of variantes) handlers[`${f}@${v.version}`] ??= await chargerHandler(v.version, f);
}

// --- Passage des cas
const lignes = [`# Banc d'essai des communications — ${new Date().toISOString().slice(0, 16)}`, '',
  `Variantes : ${variantes.map((v) => v.label).join(' · ')}. Essais par variante : ${ESSAIS}.`, ''];
const bilan = new Map();      // variante → totaux
const parFonction = new Map(); // fonction|variante → crédits
const logs = { log: console.log, warn: console.warn, error: console.error };
let numero = 0;
for (const cas of CAS) {
  numero++;
  console.log(`[${numero}/${CAS.length}] ${cas.fonction} — ${cas.titre}`);
  lignes.push(`## ${cas.fonction} — ${cas.titre}`, '');
  const entree = Object.entries(cas.entree).map(([k, v]) => `**${k}** : ${String(v).replace(/\n+/g, ' ⏎ ')}`).join('  \n');
  lignes.push(entree, '', `Fourchette de l'aide : ${cas.aide ? `${cas.aide[0]} à ${cas.aide[1]} crédits` : '—'}`, '');
  for (const v of variantes) {
    for (let essai = 1; essai <= ESSAIS; essai++) {
      mesure = { statut: 0 };
      forcerEffort = v.effort ?? null;
      const debut = Date.now();
      let res = {};
      console.log = console.warn = console.error = () => {};
      try {
        const r = await handlers[`${cas.fonction}@${v.version}`](new Request(`http://banc/${cas.fonction}`, {
          method: 'POST', headers: { Authorization: 'Bearer banc', 'Content-Type': 'application/json' }, body: JSON.stringify(cas.entree),
        }));
        mesure.statut = r.status;
        res = await r.json().catch(() => ({}));
      } catch (e) {
        res = { error: e.message };
      } finally {
        Object.assign(console, logs);
      }
      const duree = (Date.now() - debut) / 1000;
      const a = controles(cas, res, mesure);
      const tokens = mesure.usage?.total_tokens ?? null;
      const raisonnement = mesure.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
      const horsAide = cas.aide && typeof mesure.credits === 'number' && (mesure.credits < cas.aide[0] || mesure.credits > cas.aide[1]);
      lignes.push(`**${v.label}**${ESSAIS > 1 ? ` (essai ${essai})` : ''} — HTTP ${mesure.statut}, ${duree.toFixed(1)} s, ${tokens ?? '?'} tokens${raisonnement ? ` (dont ${raisonnement} de raisonnement)` : ''}, ${mesure.credits ?? '?'} crédits${horsAide ? ' (hors fourchette de l\'aide)' : ''}${mesure.requete?.model ? `, ${mesure.requete.model}` : ''}${mesure.requete ? ` [${parametres(mesure.requete)}]` : ''}${a.length ? ` — ⚠️ ${a.join(' ; ')}` : ''}`, '');
      if (mesure.erreurIA) lignes.push(`Erreur renvoyée par l'IA : \`${mesure.erreurIA.replace(/`/g, "'").replace(/\s+/g, ' ')}\``, '');
      if (cas.fonction === 'communication-brief' && mesure.statut === 200) {
        lignes.push(`Destinataire : ${res.destinataire ?? '—'} · ton : ${res.ton ?? '—'} · point de vue : ${res.pointDeVue ?? '—'}`, '',
          citation(res.contenu || '(vide)'), '', `Manques signalés : ${(res.manques || []).length ? res.manques.map((m) => `« ${m} »`).join(' ; ') : 'aucun'}`, '');
      } else {
        lignes.push(citation(texteProduit(cas, res) || res.error || '(vide)'), '');
      }
      const b = bilan.get(v.label) ?? { n: 0, ok: 0, alertes: 0, duree: 0, dureeMax: 0, tokens: 0, credits: 0, mesures: 0, tronquees: 0, horsAide: 0 };
      b.n++;
      if (mesure.statut === 200 && texteProduit(cas, res)) b.ok++;
      if (a.length) b.alertes++;
      b.duree += duree;
      b.dureeMax = Math.max(b.dureeMax, duree);
      if (typeof tokens === 'number' && typeof mesure.credits === 'number') { b.tokens += tokens; b.credits += mesure.credits; b.mesures++; }
      if (mesure.fin === 'length') b.tronquees++;
      if (horsAide) b.horsAide++;
      bilan.set(v.label, b);
      if (typeof mesure.credits === 'number') {
        const cle = `${cas.fonction}|${v.label}`;
        const pf = parFonction.get(cle) ?? { total: 0, n: 0 };
        pf.total += mesure.credits;
        pf.n++;
        parFonction.set(cle, pf);
      }
    }
  }
}

// --- Bilan
const moyenne = (total, n) => (n ? Math.round(total / n) : '—');
lignes.push('## Bilan', '', '| Variante | Réponses | Avec alerte | Tronquées | Durée moyenne | Durée max | Tokens moyens | Crédits moyens | Hors fourchette de l\'aide |', '|---|---|---|---|---|---|---|---|---|');
for (const [label, b] of bilan) {
  lignes.push(`| ${label} | ${b.ok}/${b.n} | ${b.alertes} | ${b.tronquees} | ${(b.duree / b.n).toFixed(1)} s | ${b.dureeMax.toFixed(1)} s | ${moyenne(b.tokens, b.mesures)} | ${moyenne(b.credits, b.mesures)} | ${b.horsAide} |`);
}
lignes.push('', '### Crédits moyens par fonction', '', `| Fonction | ${variantes.map((v) => v.label).join(' | ')} |`, `|---|${variantes.map(() => '---').join('|')}|`);
for (const f of new Set(CAS.map((c) => c.fonction))) {
  lignes.push(`| ${f} | ${variantes.map((v) => { const pf = parFonction.get(`${f}|${v.label}`); return pf ? moyenne(pf.total, pf.n) : '—'; }).join(' | ')} |`);
}
const rapport = join(TMP, `rapport-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.md`);
writeFileSync(rapport, `${lignes.join('\n')}\n`, 'utf8');
console.log(`\n${lignes.slice(lignes.indexOf('## Bilan') + 2).join('\n')}\n\nRapport complet : ${rapport}`);
