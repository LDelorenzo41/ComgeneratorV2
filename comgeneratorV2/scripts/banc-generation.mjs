#!/usr/bin/env node
// scripts/banc-generation.mjs
//
// Banc d'essai des outils de génération longue : exercises (supports
// d'exercices), lessons (séances), scenario (scénarios pédagogiques). Exécute
// la vraie Edge Function (version d'un commit git ET copie de travail),
// Supabase simulé, appels à l'IA réels, sur des cas types. Sert à valider un
// modèle ou un prompt AVANT déploiement (exemple : bascule vers GPT-6 Luna,
// décembre 2026). Pendant de scripts/banc-communications.mjs.
//
//   node scripts/banc-generation.mjs --fonction exercises [--cas fichier.json]
//        [--reference origin/main] [--efforts low] [--essais 1]
//        [--parallele 3] [--filtre motif] [--simuler-ia reponse.md]
//
// - Variantes essayées sur chaque cas, sans choix de modèle (comme le site) :
//     « déployé » : fonction du commit de référence (ce qui tourne en
//       production si la référence est bien la version déployée) ;
//     « modifié » : fonction de la copie de travail ;
//     « modifié, raisonnement X » : idem, avec le niveau de raisonnement envoyé
//       à GPT-6 Luna remplacé au vol par X (--efforts, liste séparée par des
//       virgules, vide pour aucune) ; le code n'est pas modifié pour autant.
// - Cas : scripts/banc-<fonction>-cas.json par défaut ; --filtre ne garde que
//   les cas dont le titre correspond (expression régulière). --parallele :
//   nombre de générations menées en même temps.
// - Mesures : statut HTTP, durée, tokens (dont raisonnement), crédits débités,
//   modèle et paramètres réellement envoyés, longueur de la réponse.
// - Contrôles, au plus près de ce que le site affiche : réponse vide ou
//   tronquée ; durée au-delà de 150 s (la fonction serait coupée en
//   production, plan gratuit) ; réponse enveloppée dans un bloc de code ;
//   tableaux découpés comme le fait convertMarkdownTablesToHtml
//   (src/lib/phaseExtractor.ts, qui prend toujours la 2e ligne pour la ligne
//   de séparation) ; formules refusées par KaTeX ; diagrammes mermaid que le
//   site ne pourrait pas afficher (même nettoyage que
//   src/components/ui/MermaidBlock.tsx, puis analyse par la version de mermaid
//   installée) ; graphiques ```chart refusés par ChartBlock.tsx ; images
//   externes ; nombre de lignes du plus grand tableau (« lignesTableau ») ;
//   séances : somme des durées annoncées dans les titres de phase, comparée
//   à la durée demandée ; faits attendus et formules interdites (expressions
//   régulières du cas, « attendus » et « interdits »). Les crédits sont
//   comparés à la fourchette du cas (« aide »), tirée des estimations de
//   l'aide intégrée.
// - Scénarios : leur page n'utilise pas le rendu Markdown commun ; les
//   contrôles de tableaux, diagrammes, graphiques et formules y sont remplacés
//   par ceux de la page (src/pages/ScenarioPedagogiquePage.tsx) : séances lues
//   par parseMarkdownTable comparées à nombreSeances (une séance mal formée
//   disparaît sans message), colonnes vides, notes lues par
//   extractAdditionalNotes, mises en forme que la page affiche brutes.
// - Clé OpenAI : variable OPENAI_API_KEY. Dans une session Claude Code cloud,
//   la clé est injectée par le proxy : lancer avec NODE_USE_ENV_PROXY=1, sans
//   clé. --simuler-ia remplace l'IA par le contenu d'un fichier, pour vérifier
//   le banc lui-même sans coût.
// - Cas fictifs, sans donnée d'élève réelle, sans RAG (useRag: false).
//   Rapport, réponses complètes et resultats.json écrits dans le dossier
//   temporaire du système (chemin affiché à la fin), hors du dépôt.
// Coût : de quelques centimes à quelques dizaines de centimes par passage.

import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ICI = dirname(fileURLToPath(import.meta.url));
const APP = join(ICI, '..');
const FN = join(APP, 'supabase/functions');
const exiger = createRequire(join(APP, 'package.json'));
const esbuild = exiger('esbuild');
const katex = exiger('katex');
const ecrire = console.log;

const arg = (nom, defaut) => {
  const i = process.argv.indexOf(`--${nom}`);
  return i > 0 ? process.argv[i + 1] ?? '' : defaut;
};
const FONCTION = arg('fonction', '');
if (!['exercises', 'lessons', 'scenario'].includes(FONCTION)) {
  console.error('Préciser la fonction : --fonction exercises, lessons ou scenario.');
  process.exit(1);
}
const EFFORTS = arg('efforts', 'low').split(',').map((e) => e.trim()).filter(Boolean);
const ESSAIS = Math.max(1, Number(arg('essais', '1')));
const PARALLELE = Math.max(1, Number(arg('parallele', '3')));
const REFERENCE = arg('reference', 'origin/main');
const FILTRE = arg('filtre', '');
const SIMULATION = arg('simuler-ia', '') ? readFileSync(arg('simuler-ia', ''), 'utf8') : null;
const CAS = JSON.parse(readFileSync(arg('cas', join(ICI, `banc-${FONCTION}-cas.json`)), 'utf8'))
  .filter((c) => !FILTRE || new RegExp(FILTRE, 'i').test(c.titre));
const CLE = process.env.OPENAI_API_KEY || 'proxy-injected';
const TMP = join(tmpdir(), 'banc-generation');
const DOSSIER = join(TMP, `${FONCTION}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}`);
mkdirSync(DOSSIER, { recursive: true });

// --- Charger la fonction d'une version donnée, en capturant son handler
const racine = execFileSync('git', ['-C', APP, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const relatif = relative(racine, FN).split(sep).join('/');
const nomFichier = (version) => version.replace(/[^a-zA-Z0-9]/g, '_');
function source(version) {
  if (version === 'copie') return join(FN, FONCTION, 'index.ts');
  const dir = join(TMP, `src-${nomFichier(version)}`);
  const partages = execFileSync('git', ['-C', racine, 'ls-tree', '--name-only', `${version}:${relatif}/_shared`], { encoding: 'utf8' })
    .split('\n').filter((f) => f.endsWith('.ts')).map((f) => `_shared/${f}`);
  for (const f of [`${FONCTION}/index.ts`, ...partages]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), execFileSync('git', ['-C', racine, 'show', `${version}:${relatif}/${f}`], { maxBuffer: 1e8 }));
  }
  return join(dir, FONCTION, 'index.ts');
}
// Les fonctions importent supabase-js depuis esm.sh (Deno) : ramené au paquet
// installé pour le front. La bannière permet aux dépendances CommonJS
// assemblées dans un module ESM d'appeler require().
const SUPABASE_JS = exiger.resolve('@supabase/supabase-js');
const BANNIERE = "import { createRequire as __bancRequire } from 'node:module'; const require = __bancRequire(import.meta.url);";
const env = {
  SUPABASE_URL: 'https://supabase.banc', SUPABASE_SERVICE_ROLE_KEY: 'banc', SUPABASE_ANON_KEY: 'banc',
  OPENAI_API_KEY: CLE, MISTRAL_API_KEY: process.env.MISTRAL_API_KEY || 'absente',
};
async function chargerHandler(version) {
  const sortie = join(TMP, `${FONCTION}-${nomFichier(version)}.mjs`);
  await esbuild.build({
    entryPoints: [source(version)], bundle: true, platform: 'node', format: 'esm', outfile: sortie, logLevel: 'error', banner: { js: BANNIERE },
    plugins: [{ name: 'esm.sh', setup: (b) => b.onResolve({ filter: /^https:\/\/esm\.sh\/@supabase\/supabase-js/ }, () => ({ path: SUPABASE_JS })) }],
  });
  let handler;
  globalThis.Deno = { env: { get: (k) => env[k] }, serve: (h) => { handler = h; } };
  await import(`${pathToFileURL(sortie).href}?v=${Date.now()}`);
  if (!handler) throw new Error(`${FONCTION} (${version}) n'a pas appelé Deno.serve`);
  return handler;
}

// --- fetch : Supabase simulé, appels à l'IA réels. Chaque requête au banc a
// sa propre mesure (AsyncLocalStorage) : plusieurs peuvent tourner à la fois.
const vraiFetch = globalThis.fetch;
const contexte = new AsyncLocalStorage();
const UTILISATEUR = '00000000-0000-4000-8000-000000000001';
const reponseJson = (o, entetes = {}, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json', ...entetes } });
globalThis.fetch = async (url, init = {}) => {
  const u = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
  const m = contexte.getStore() ?? { appelsIA: [], nonSimules: [] };
  if (u.startsWith('https://supabase.banc')) {
    const chemin = new URL(u).pathname;
    if (chemin === '/auth/v1/user') return reponseJson({ id: UTILISATEUR, aud: 'authenticated', role: 'authenticated' });
    if (chemin === '/rest/v1/profiles') {
      // .single() de supabase-js demande un objet, les autres lectures un tableau
      const profil = { user_id: UTILISATEUR, tokens: 100000 };
      return reponseJson(String(new Headers(init.headers).get('accept')).includes('vnd.pgrst.object') ? profil : [profil]);
    }
    if (chemin === '/rest/v1/credit_ledger') return reponseJson([], { 'Content-Range': '*/0' });
    if (chemin === '/rest/v1/rpc/consume_credits') {
      m.credits = JSON.parse(init.body || '{}').p_amount ?? null;
      return reponseJson(99000);
    }
    m.nonSimules.push(`${init.method || 'GET'} ${chemin}`);
    return reponseJson({ message: 'non simulé par le banc' }, {}, 404);
  }
  let corps = {};
  try { corps = JSON.parse(init.body || '{}'); } catch { /* corps non JSON */ }
  if (m.effort && corps.model === 'gpt-6-luna') {
    corps = { ...corps, reasoning_effort: m.effort };
    init = { ...init, body: JSON.stringify(corps) };
  }
  const appel = { requete: corps };
  m.appelsIA.push(appel);
  const debut = Date.now();
  let statut;
  let texte;
  if (SIMULATION !== null) {
    statut = 200;
    texte = JSON.stringify({ choices: [{ message: { content: SIMULATION }, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 } });
  } else {
    const rep = await vraiFetch(u, init);
    statut = rep.status;
    texte = await rep.text();
  }
  appel.duree = (Date.now() - debut) / 1000;
  appel.statut = statut;
  if (statut >= 400) appel.erreur = texte.slice(0, 300);
  try {
    const d = JSON.parse(texte);
    appel.usage = d.usage ?? null;
    appel.fin = d.choices?.[0]?.finish_reason ?? null;
  } catch { /* réponse non JSON */ }
  return new Response(texte, { status: statut, headers: { 'Content-Type': 'application/json' } });
};

// --- Diagrammes : nettoyage de MermaidBlock.tsx, puis analyse par la version
// de mermaid installée pour le front (analyse seule, sans DOM : DOMPurify est
// remplacé par un neutre). Une analyse à la fois : mermaid garde un état global.
let outilsMermaid;
async function chargerMermaid() {
  const composant = readFileSync(join(APP, 'src/components/ui/MermaidBlock.tsx'), 'utf8');
  const debut = composant.indexOf('function sanitizeMermaid(');
  const fin = composant.indexOf('\nconst MermaidBlock', debut);
  if (debut < 0 || fin < 0) throw new Error('sanitizeMermaid introuvable dans src/components/ui/MermaidBlock.tsx');
  const { code } = esbuild.transformSync(composant.slice(debut, fin), { loader: 'ts' });
  const nettoyer = new Function(`${code}\nreturn sanitizeMermaid;`)();
  const neutre = join(TMP, 'dompurify-neutre.mjs');
  writeFileSync(neutre, 'export default { isSupported: true, addHook() {}, removeHook() {}, removeHooks() {}, removeAllHooks() {}, setConfig() {}, clearConfig() {}, sanitize: (s) => String(s) };\n');
  const entree = join(TMP, 'mermaid-entree.mjs');
  writeFileSync(entree, "export { default } from 'mermaid';\n");
  const sortie = join(TMP, 'mermaid-banc.mjs');
  await esbuild.build({
    entryPoints: [entree], bundle: true, platform: 'node', format: 'esm', outfile: sortie, logLevel: 'error', banner: { js: BANNIERE },
    nodePaths: [join(APP, 'node_modules')],
    plugins: [{ name: 'dompurify', setup: (b) => b.onResolve({ filter: /^dompurify$/ }, () => ({ path: neutre })) }],
  });
  return { nettoyer, mermaid: (await import(pathToFileURL(sortie).href)).default };
}
let fileMermaid = Promise.resolve();
function diagramme(code) {
  const analyse = fileMermaid.then(async () => {
    outilsMermaid ??= await chargerMermaid();
    const { nettoyer, mermaid } = outilsMermaid;
    let erreur = null;
    const valide = async (c) => {
      try { await mermaid.parse(c); return true; } catch (e) { erreur = String(e?.message ?? e).split('\n').slice(0, 3).join(' ').replace(/\s+/g, ' '); return false; }
    };
    const brut = await valide(code);
    const nettoye = nettoyer(code);
    // Second essai du composant quand le premier échoue : nettoyage plus agressif
    const agressif = nettoye.replace(/[?!]/g, '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
    const affichable = (await valide(nettoye)) || (await valide(agressif));
    return { affichable, brut, erreur: affichable ? null : erreur };
  });
  fileMermaid = analyse.catch(() => {});
  return analyse;
}

// --- Graphiques : conditions de ChartBlock.tsx (JSON lisible, type et data),
// plus les types et échelles que Chart.js connaît sur le site.
const TYPES_GRAPHIQUES = ['bar', 'line', 'pie', 'doughnut', 'radar', 'polarArea', 'scatter', 'bubble'];
function defautGraphique(code) {
  let o;
  try { o = JSON.parse(code); } catch { return 'JSON invalide'; }
  if (!o || !o.type || !o.data) return 'type ou data absent';
  if (!TYPES_GRAPHIQUES.includes(o.type)) return `type « ${o.type} » inconnu`;
  if (!Array.isArray(o.data.datasets) || !o.data.datasets.length) return 'aucune série de données';
  const echelle = Object.values(o.options?.scales ?? {}).map((s) => s?.type)
    .find((t) => t && !['linear', 'category', 'radialLinear'].includes(t));
  return echelle ? `échelle « ${echelle} » non chargée par ChartBlock.tsx` : null;
}

// --- Tableaux, découpés comme le fait convertMarkdownTablesToHtml : suite de
// lignes qui commencent et finissent par « | », dont la 2e est toujours sautée.
const SEPARATION = /^\|(\s*:?-+:?\s*\|)+$/;
function tableaux(texte) {
  const liste = [];
  let courant = null;
  for (const ligne of texte.split('\n')) {
    const t = ligne.trim();
    if (t.length > 1 && t.startsWith('|') && t.endsWith('|')) { (courant ??= []).push(t); continue; }
    if (courant) liste.push(courant);
    courant = null;
  }
  if (courant) liste.push(courant);
  const largeur = (l) => l.slice(1, -1).split('|').length;
  return liste.map((l) => ({
    lignes: Math.max(0, l.length - 2),
    isolee: l.length === 1,
    sansSeparation: l.length > 1 && !SEPARATION.test(l[1]),
    irregulieres: l.slice(2).filter((x) => largeur(x) !== largeur(l[0])).length,
  }));
}

// --- Formules : délimiteurs que normalizeLatexDelimiters convertit, dans le
// même ordre, puis rendu par KaTeX (une formule refusée s'affiche en rouge).
function formules(texte) {
  const liste = [];
  let reste = texte;
  for (const motif of [/\\\[(.+?)\\\]/gs, /\$\$(.+?)\$\$/gs, /\\\((.+?)\\\)/g, /(?<!\$)\$(?!\$)(.+?)(?<!\$)\$(?!\$)/g]) {
    reste = reste.replace(motif, (_t, expr) => { liste.push(expr.trim()); return ' '; });
  }
  return liste.map((expr) => {
    try { katex.renderToString(expr, { throwOnError: true }); return { expr, valide: true }; } catch { return { expr, valide: false }; }
  });
}

// --- Séances : durée annoncée dans chaque titre de phase (« ### … Phase 2 :
// … — 35 min »), [min, max] pour une fourchette (« 12-15 min »), null si le
// titre n'en donne pas. Leur somme doit faire la durée demandée.
function dureesPhases(texte) {
  return [...texte.matchAll(/^#{2,4}[^\n]*?\bPhase\s*\d+\b([^\n]*)$/gim)].map(([, suite]) => {
    const f = suite.match(/(\d+)\s*(?:-|–|à)\s*(\d+)\s*min/i);
    if (f) return [Number(f[1]), Number(f[2])];
    const d = suite.match(/(\d+)\s*min/i);
    return d ? [Number(d[1]), Number(d[1])] : null;
  });
}

// --- Scénarios : fonctions de lecture de la page, extraites telles quelles.
// La page n'affiche dans les cellules que gras, italique, code et <br>, et
// dans les notes que les titres ## et ###, les lignes en gras et les puces.
let lecteurScenario;
function chargerLecteurScenario() {
  const page = readFileSync(join(APP, 'src/pages/ScenarioPedagogiquePage.tsx'), 'utf8');
  const debut = page.indexOf('const parseMarkdownTable = (');
  const finNotes = "    return '';\n  };";
  const fin = page.indexOf(finNotes, page.indexOf('const extractAdditionalNotes = (', debut));
  if (debut < 0 || fin < 0) throw new Error('parseMarkdownTable ou extractAdditionalNotes introuvable dans src/pages/ScenarioPedagogiquePage.tsx');
  const { code } = esbuild.transformSync(`type SeanceRow = Record<string, string>;\n${page.slice(debut, fin + finNotes.length)}`, { loader: 'ts' });
  return new Function(`${code}\nreturn { parseMarkdownTable, extractAdditionalNotes };`)();
}
function analyserScenario(contenu, alertes, remarques, mesures) {
  lecteurScenario ??= chargerLecteurScenario();
  const seances = lecteurScenario.parseMarkdownTable(contenu);
  mesures.seances = seances.length;
  if (!seances.length) alertes.push('aucune séance lue par la page : réponse affichée en texte brut');
  else if (mesures.seancesAttendues && seances.length !== mesures.seancesAttendues) {
    alertes.push(`${seances.length} séance(s) lue(s) par la page au lieu de ${mesures.seancesAttendues}`);
  }
  const incompletes = seances.filter((s) => [s.phaseObjectif, s.obstaclesDiff, s.activitesDispositifs, s.evaluationCriteres].some((c) => !c.trim())).length;
  if (incompletes) alertes.push(`${incompletes} séance(s) avec une colonne vide`);
  const debordantes = seances.filter((s) => s.evaluationCriteres.includes(' | ')).length;
  if (debordantes) remarques.push(`${debordantes} séance(s) à plus de 5 colonnes : le surplus est regroupé dans la dernière`);
  const notes = lecteurScenario.extractAdditionalNotes(contenu).split('\n').map((l) => l.trim());
  if (!notes.join('')) alertes.push('notes pédagogiques absentes de la page');
  if (notes.some((l) => l.startsWith('|'))) remarques.push('tableau dans les notes : affiché en texte brut');
  if (notes.some((l) => /^(#|#{4,})\s/.test(l))) remarques.push('titre de niveau 1 ou 4 et plus dans les notes : affiché avec ses #');
  const nbFormules = formules(contenu).length;
  if (nbFormules) remarques.push(`${nbFormules} formule(s) LaTeX affichée(s) brute(s) : la page des scénarios n'utilise pas KaTeX`);
}

// --- Contrôles automatiques
// Typographie française des modèles : apostrophe courbe, espaces insécables,
// ramenées aux caractères simples des expressions régulières des cas.
const normaliser = (t) => String(t ?? '').replace(/[’‘]/g, "'").replace(/[\u00a0\u202f]/g, ' ');
async function analyser(cas, contenu, m, statut, res, duree) {
  const alertes = [];
  const remarques = [];
  const mesures = { caracteres: contenu.length, tableaux: 0, lignesTableauMax: 0, diagrammes: 0, diagrammesAffichables: 0, graphiques: 0, graphiquesValides: 0, formules: 0, formulesValides: 0,
    ...(FONCTION === 'scenario' && { seances: 0, seancesAttendues: Number(cas.entree?.nombreSeances) || 0 }),
    ...(FONCTION === 'lessons' && { dureePhases: null }) };
  if (statut !== 200) alertes.push(`HTTP ${statut}${res.error ? ` (${res.error})` : ''}`);
  if (statut === 200 && !contenu) alertes.push('réponse vide');
  if (m.appelsIA.some((a) => a.fin === 'length')) alertes.push('réponse tronquée (plafond de tokens atteint)');
  if (duree > 150) alertes.push(`${Math.round(duree)} s : au-delà de 150 s, la fonction serait coupée en production`);
  else if (duree > 120) remarques.push(`${Math.round(duree)} s, proche de la limite de 150 s`);
  if (m.nonSimules.length) remarques.push(`appels Supabase non simulés : ${[...new Set(m.nonSimules)].join(', ')}`);
  if (!contenu) return { alertes, remarques, mesures };

  if (/^\s*```/.test(contenu) && !/^\s*```(mermaid|chart)/.test(contenu)) alertes.push('réponse enveloppée dans un bloc de code');
  if (FONCTION === 'scenario') analyserScenario(contenu, alertes, remarques, mesures);
  else await analyserRendu(cas, contenu, alertes, remarques, mesures);
  const texte = normaliser(contenu);
  for (const motif of cas.attendus || []) if (!new RegExp(motif, 'i').test(texte)) alertes.push(`attendu absent : ${motif}`);
  for (const motif of cas.interdits || []) if (new RegExp(motif, 'i').test(texte)) alertes.push(`interdit présent : ${motif}`);
  return { alertes, remarques, mesures };
}

// Rendu Markdown commun (supports d'exercices, séances)
async function analyserRendu(cas, contenu, alertes, remarques, mesures) {
  for (const t of tableaux(contenu)) {
    mesures.tableaux++;
    mesures.lignesTableauMax = Math.max(mesures.lignesTableauMax, t.lignes);
    if (t.isolee) alertes.push('ligne de tableau isolée, affichée brute');
    if (t.sansSeparation) alertes.push("tableau sans ligne de séparation : sa 2e ligne disparaît à l'affichage");
    if (t.irregulieres) remarques.push(`tableau : ${t.irregulieres} ligne(s) au nombre de colonnes différent de l'en-tête`);
  }
  if (cas.lignesTableau && mesures.lignesTableauMax !== cas.lignesTableau) {
    alertes.push(`plus grand tableau : ${mesures.lignesTableauMax} lignes au lieu de ${cas.lignesTableau}`);
  }
  for (const [, langue, code] of contenu.matchAll(/^[ \t]*```([\w-]*)[^\n]*\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)) {
    const bloc = code.replace(/\n$/, '');
    if (langue === 'mermaid') {
      mesures.diagrammes++;
      const d = await diagramme(bloc);
      if (d.affichable) mesures.diagrammesAffichables++;
      else alertes.push(`diagramme non affichable (${d.erreur})`);
      if (d.affichable && !d.brut) remarques.push('diagramme réparé par le nettoyage du site');
    } else if (langue === 'chart') {
      mesures.graphiques++;
      const defaut = defautGraphique(bloc);
      if (defaut) alertes.push(`graphique non affiché (${defaut})`);
      else mesures.graphiquesValides++;
    } else {
      remarques.push(`bloc de code ${langue ? `« ${langue} »` : 'sans langue'}, affiché tel quel`);
    }
  }
  for (const f of formules(contenu)) {
    mesures.formules++;
    if (f.valide) mesures.formulesValides++;
    else alertes.push(`formule refusée par KaTeX : ${f.expr.slice(0, 60)}`);
  }
  // L'export PDF des séances (jsPDF, texte seul) écrit les formules telles quelles
  if (FONCTION === 'lessons' && mesures.formules) remarques.push(`${mesures.formules} formule(s) LaTeX : affichées à l'écran, brutes dans l'export PDF`);
  if (FONCTION === 'lessons') {
    const phases = dureesPhases(normaliser(contenu));
    if (phases.length) {
      const bas = phases.reduce((s, p) => s + (p?.[0] ?? 0), 0);
      const haut = phases.reduce((s, p) => s + (p?.[1] ?? 0), 0);
      const demandee = Number(cas.entree?.duration);
      mesures.dureePhases = bas === haut ? String(bas) : `${bas} à ${haut}`;
      if (phases.includes(null)) alertes.push(`${phases.filter((p) => !p).length} titre(s) de phase sans durée`);
      else if (bas !== demandee || haut !== demandee) alertes.push(`phases : ${mesures.dureePhases} min au total au lieu de ${demandee}`);
    }
  }
  if (/!\[[^\]]*\]\(\s*(https?:)?\/\//.test(contenu) || /<img[^>]+src=["']?(https?:)?\/\//i.test(contenu)) {
    alertes.push("image externe (ne s'affichera pas)");
  }
}

// --- Paramètres réellement envoyés à l'IA, en abrégé
function parametres(req) {
  if (!req) return '';
  const p = [];
  for (const cle of ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'temperature', 'reasoning_effort']) {
    if (req[cle] !== undefined) p.push(`${cle} ${req[cle]}`);
  }
  if (req.reasoning?.effort) p.push(`reasoning.effort ${req.reasoning.effort}`);
  return p.join(', ');
}

// --- Variantes
let refCourte = REFERENCE;
try {
  refCourte = `${REFERENCE}, ${execFileSync('git', ['-C', racine, 'rev-parse', '--short', REFERENCE], { encoding: 'utf8' }).trim()}`;
} catch {
  console.error(`Référence introuvable : ${REFERENCE}. Lancer d'abord « git fetch origin main », ou passer --reference <commit>.`);
  process.exit(1);
}
const variantes = [
  { label: `déployé (${refCourte})`, version: REFERENCE, court: 'deploye' },
  { label: 'modifié (copie de travail)', version: 'copie', court: 'modifie' },
  ...EFFORTS.map((e) => ({ label: `modifié, raisonnement ${e}`, version: 'copie', effort: e, court: `raisonnement-${e}` })),
];
const handlers = {};
for (const v of variantes) handlers[v.version] ??= await chargerHandler(v.version);

// --- Passage des cas, PARALLELE générations à la fois
const taches = [];
CAS.forEach((cas, i) => {
  for (let essai = 1; essai <= ESSAIS; essai++) for (const v of variantes) taches.push({ numero: i + 1, cas, v, essai });
});
const resultats = [];
async function executer(t) {
  const m = { appelsIA: [], nonSimules: [], effort: t.v.effort ?? null, credits: null };
  const debut = Date.now();
  let statut = 0;
  let res = {};
  try {
    const r = await contexte.run(m, () => handlers[t.v.version](new Request(`http://banc/${FONCTION}`, {
      method: 'POST', headers: { Authorization: 'Bearer banc', 'Content-Type': 'application/json' }, body: JSON.stringify(t.cas.entree),
    })));
    statut = r.status;
    const brut = await r.text();
    try { res = JSON.parse(brut); } catch { res = { error: brut.slice(0, 300) }; }
  } catch (e) {
    res = { error: e.message };
  }
  const duree = (Date.now() - debut) / 1000;
  const contenu = typeof res.content === 'string' ? res.content : '';
  const analyse = await analyser(t.cas, contenu, m, statut, res, duree);
  const fichier = `${String(t.numero).padStart(2, '0')}-${t.v.court}${ESSAIS > 1 ? `-essai${t.essai}` : ''}.md`;
  writeFileSync(join(DOSSIER, fichier), contenu || res.error || '(vide)', 'utf8');
  resultats.push({
    numero: t.numero, titre: t.cas.titre, variante: t.v.label, essai: t.essai, statut, duree, credits: m.credits,
    contenu, erreur: res.error ?? null, fichier, ...analyse,
    appelsIA: m.appelsIA.map(({ requete, ...a }) => ({ ...a, modele: requete.model ?? null, parametres: parametres(requete) })),
  });
  ecrire(`[${resultats.length}/${taches.length}] cas ${t.numero} · ${t.v.label}${ESSAIS > 1 ? ` · essai ${t.essai}` : ''} : HTTP ${statut}, ${duree.toFixed(0)} s${analyse.alertes.length ? `, ${analyse.alertes.length} alerte(s)` : ''}`);
}
const consoles = { log: console.log, warn: console.warn, error: console.error, info: console.info, debug: console.debug };
console.log = console.warn = console.error = console.info = console.debug = () => {};
try {
  let suivante = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLELE, taches.length) }, async () => {
    while (suivante < taches.length) await executer(taches[suivante++]);
  }));
} finally {
  Object.assign(console, consoles);
}

// --- Rapport
const rang = (r) => r.numero * 1e4 + variantes.findIndex((v) => v.label === r.variante) * 100 + r.essai;
resultats.sort((a, b) => rang(a) - rang(b));
const tokensDe = (r) => r.appelsIA.reduce((s, a) => s + (a.usage?.total_tokens ?? 0), 0);
const raisonnementDe = (r) => r.appelsIA.reduce((s, a) => s + (a.usage?.completion_tokens_details?.reasoning_tokens ?? 0), 0);
const horsAide = (cas, r) => cas.aide && typeof r.credits === 'number' && (r.credits < cas.aide[0] || r.credits > cas.aide[1]);
const resume = (me) => (FONCTION === 'scenario'
  ? `${me.caracteres} caractères, ${me.seances}/${me.seancesAttendues} séances lues par la page`
  : `${me.caracteres} caractères, ${me.tableaux} tableau(x), ${me.diagrammes} diagramme(s), ${me.graphiques} graphique(s), ${me.formules} formule(s)${me.dureePhases ? `, phases : ${me.dureePhases} min` : ''}`);
const lignes = [`# Banc d'essai ${FONCTION} — ${new Date().toISOString().slice(0, 16)}`, '',
  `Variantes : ${variantes.map((v) => v.label).join(' · ')}. Essais par variante : ${ESSAIS}.${SIMULATION !== null ? ' **IA simulée** (--simuler-ia).' : ''}`, ''];
CAS.forEach((cas, i) => {
  lignes.push(`## ${i + 1}. ${cas.titre}`, '');
  lignes.push(Object.entries(cas.entree).map(([k, v]) => {
    const t = String(v).replace(/\s+/g, ' ');
    return `**${k}** : ${t.length > 300 ? `${t.slice(0, 300)}…` : t}`;
  }).join('  \n'), '', `Fourchette de l'aide : ${cas.aide ? `${cas.aide[0]} à ${cas.aide[1]} crédits` : '—'}`, '');
  for (const r of resultats.filter((x) => x.numero === i + 1)) {
    const ia = r.appelsIA.filter((a) => a.modele).at(-1);
    const me = r.mesures;
    const tokens = tokensDe(r);
    const raisonnement = raisonnementDe(r);
    lignes.push(`**${r.variante}**${ESSAIS > 1 ? ` (essai ${r.essai})` : ''} — HTTP ${r.statut}, ${r.duree.toFixed(1)} s, ${tokens || '?'} tokens${raisonnement ? ` (dont ${raisonnement} de raisonnement)` : ''}, ${r.credits ?? '?'} crédits${horsAide(cas, r) ? " (hors fourchette de l'aide)" : ''}${ia ? `, ${ia.modele} [${ia.parametres}]` : ''} — ${resume(r.mesures)} — réponse complète : ${r.fichier}`, '');
    if (r.alertes.length) lignes.push(...r.alertes.map((a) => `- ⚠️ ${a}`), '');
    if (r.remarques.length) lignes.push(...r.remarques.map((a) => `- ${a}`), '');
    for (const a of r.appelsIA.filter((x) => x.erreur)) lignes.push(`Erreur renvoyée par l'IA : \`${a.erreur.replace(/`/g, "'").replace(/\s+/g, ' ')}\``, '');
  }
});
const moyenne = (liste) => (liste.length ? Math.round(liste.reduce((s, x) => s + x, 0) / liste.length) : '—');
const fraction = (rs, total, ok) => `${rs.reduce((s, r) => s + r.mesures[ok], 0)}/${rs.reduce((s, r) => s + r.mesures[total], 0)}`;
const colonnes = FONCTION === 'scenario'
  ? [['Séances lues par la page', (rs) => fraction(rs, 'seancesAttendues', 'seances')]]
  : [
    ['Tableaux', (rs) => rs.reduce((s, r) => s + r.mesures.tableaux, 0)],
    ['Diagrammes affichables', (rs) => fraction(rs, 'diagrammes', 'diagrammesAffichables')],
    ['Graphiques valides', (rs) => fraction(rs, 'graphiques', 'graphiquesValides')],
    ['Formules valides', (rs) => fraction(rs, 'formules', 'formulesValides')],
    ...(FONCTION === 'lessons' ? [['Phases totalisant la durée', (rs) => `${rs.filter((r) => r.mesures.dureePhases === String(Number(CAS[r.numero - 1].entree?.duration))).length}/${rs.length}`]] : []),
  ];
lignes.push('## Bilan', '',
  `| Variante | Réponses | Avec alerte | Tronquées | Durée moyenne | Durée max | Tokens moyens | Crédits moyens | Hors fourchette de l'aide | Caractères moyens | ${colonnes.map(([titre]) => titre).join(' | ')} |`,
  `|${'---|'.repeat(10 + colonnes.length)}`);
for (const v of variantes) {
  const rs = resultats.filter((r) => r.variante === v.label);
  if (!rs.length) continue;
  const ok = rs.filter((r) => r.statut === 200 && r.contenu);
  const casDe = (r) => CAS[r.numero - 1];
  lignes.push(`| ${v.label} | ${ok.length}/${rs.length} | ${rs.filter((r) => r.alertes.length).length} | ${rs.filter((r) => r.appelsIA.some((a) => a.fin === 'length')).length} | ${(rs.reduce((s, r) => s + r.duree, 0) / rs.length).toFixed(1)} s | ${Math.max(...rs.map((r) => r.duree)).toFixed(1)} s | ${moyenne(ok.map(tokensDe).filter(Boolean))} | ${moyenne(rs.map((r) => r.credits).filter((c) => typeof c === 'number'))} | ${rs.filter((r) => horsAide(casDe(r), r)).length} | ${moyenne(ok.map((r) => r.mesures.caracteres))} | ${colonnes.map(([, valeur]) => valeur(rs)).join(' | ')} |`);
}
writeFileSync(join(DOSSIER, 'rapport.md'), `${lignes.join('\n')}\n`, 'utf8');
writeFileSync(join(DOSSIER, 'resultats.json'), JSON.stringify({ fonction: FONCTION, date: new Date().toISOString(), reference: refCourte, variantes: variantes.map((v) => v.label), cas: CAS, resultats }, null, 1), 'utf8');
ecrire(`\n${lignes.slice(lignes.indexOf('## Bilan') + 2).join('\n')}\n\nRapport : ${join(DOSSIER, 'rapport.md')}\nRéponses complètes et resultats.json : ${DOSSIER}`);
