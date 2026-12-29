# ProfAssist — dossier de contexte stratégique

*Établi le 17 août 2026, à l'issue d'un audit complet de l'architecture.
Ce document est la mémoire du projet : il consigne les mesures, les décisions,
leurs justifications, et les hypothèses que les mesures ont invalidées.
À lire avant toute décision d'architecture ; à mettre à jour après chaque
décision structurante.*

---

## 1. L'objectif réel

L'exploitant part en **retraite progressive** de l'Éducation nationale et doit
**fermer sa micro-entreprise début mai 2027**. À cette date :

- plus aucun revenu ne peut être encaissé — contrainte de statut, pas arbitrage commercial ;
- aucun coût récurrent ne doit subsister.

L'objectif n'est donc pas la croissance mais la **survie de l'outil à coût nul**.
Repli assumé si l'exploitation devenait trop lourde : fermeture annoncée avec un
an de préavis.

**Conséquence méthodologique** : toute proposition d'optimisation de croissance,
de monétisation ou de mise à l'échelle est hors sujet. Le seul critère est la
réduction du coût d'exploitation et de la charge de maintenance.

---

## 2. Les mesures de production (17 août 2026)

Toutes issues de requêtes SQL réelles. Ce sont elles qui ont tranché les
décisions, contre plusieurs intuitions de départ.

### Base d'utilisateurs

| Indicateur | Valeur |
|---|---|
| Comptes inscrits | **678** |
| Utilisateurs ayant constitué une banque de séances | **40** |
| …une banque d'appréciations | 20 |
| …une banque de scénarios | 18 |
| Utilisateurs actifs par mois (generation_events) | 2 à 20 |
| Générations sur 12 mois | 346 *(minoré, voir § 3)* |

### Économie

| Indicateur | Valeur |
|---|---|
| Clients payants depuis le lancement | **12** |
| Chiffre d'affaires cumulé | **71 €** (hors 16 transactions de test internes, 68,50 €) |
| Taux de conversion inscription → achat | **1,8 %** |
| Transactions totales / abouties | 34 / 28 |
| Coût IA réel | **de l'ordre de quelques euros par an** |

### Volumes de données — le chiffre qui a tout changé

| Table | Contenus | Utilisateurs | Taille estimée |
|---|---|---|---|
| `lessons_bank` | 169 | 40 | ~2,5 Mo |
| `appreciations` | 83 | 20 | ~0,12 Mo |
| `scenarios_bank` | 54 | 18 | ~1,1 Mo |
| `chatbot_answers` | 8 | 2 | ~0,03 Mo |
| **Banque totale** | **314** | ~40–60 | **~3,7 Mo** |
| Fichiers RAG (bucket) | 76 | 8 | 3,8 Mo |
| `subjects` / `signatures` / `transactions` | 310 / 6 / 34 | — | négligeable |

**L'intégralité des données utilisateurs tient dans moins de 10 Mo**, soit ~75 Ko
par utilisateur installé. Projection à 10 000 utilisateurs du même profil :
~750 Mo, un dixième du quota d'un plan Supabase Pro.

### Chatbot RAG

| Indicateur | Valeur |
|---|---|
| Comptes l'ayant utilisé, depuis toujours | **6**, dont 3 comptes internes |
| Consommation des 3 utilisateurs externes | **8 032 tokens ≈ 0,003 €** |
| Appels sur 7 mois instrumentés | 36, pour 69 656 tokens ≈ 0,02 € |
| Documents personnels déposés | 17, par 8 comptes (5 externes à 1 document) |
| Corpus global (admin) | 58 documents |
| Réponses sauvegardées en banque | 8, **toutes sur des comptes internes** |

---

## 3. Angles morts de mesure — à connaître avant d'exploiter ces chiffres

Deux défauts d'instrumentation faussent les relevés naïfs :

1. **`rag_messages` sous-compte massivement l'usage du chat.** La branche « IA
   seule » de `rag-chat` (utilisateur sans document) retourne *avant* l'étape de
   persistance : ces échanges ne laissent aucune trace. La table ne contenait
   qu'une session de décembre 2025 sur ~112 interactions réelles. **Mesurer
   l'usage du chat via `edge_function_logs`, jamais via `rag_messages`.**

2. **`generation_events` n'est fiable qu'à partir de juillet 2026.** Son backfill
   n'a pas pu reconstituer les synthèses ni les communications, faute de tables
   correspondantes. Les volumes antérieurs sont **minorés**. Seuls juillet et
   août 2026 sont complets — deux mois de vacances scolaires.

---

## 4. Décisions prises

### GO — IA en BYOK

Chaque utilisateur fournira sa propre clé API. C'est l'élément porteur de toute
la stratégie : il supprime le seul coût qui croît avec l'usage.

**Faisabilité exceptionnelle** : l'architecture s'y prêtait déjà sans le savoir.
- Un point de passage client unique : `secureApi.makeRequest()` (9 fonctions IA).
- Un point de passage serveur : `resolveAIConfig()`, qui résout endpoint,
  en-tête d'authentification et modèle. **Correction du 03/11/2026** : la fonction
  existe en 6 copies (`_shared/ai.ts`, partagée par les 4 fonctions de
  communication, et 5 copies locales dans `generate`, `synthesis`, `scenario`,
  `exercises`, `lessons`) ; elle est à unifier dans `_shared/` avant le BYOK.
- Un sélecteur de modèle utilisateur **déjà en production** (`aiModelConfig.ts`,
  paramètre `aiModel`), qui a validé le circuit de bout en bout. Carte masquée le
  08/11/2026 (le serveur choisit le modèle outil par outil) : le circuit `aiModel`
  reste en place pour un choix de modèle en BYOK.

Le BYOK est donc un changement de configuration par requête, pas une refonte.
Les prompts — le véritable actif produit — restent côté serveur.

**Architecture retenue : clé côté client, transmise par requête, jamais
persistée côté serveur** (option B des quatre étudiées). Elle réutilise
l'intégralité des Edge Functions, conserve les prompts et les garde-fous côté
serveur, et n'expose ProfAssist à aucune responsabilité de dépositaire. Une
option « clé chiffrée au repos » (Vault Supabase) reste possible plus tard, en
opt-in, pour le confort multi-appareils.

**Préalable non négociable** : ne pas accepter de clés utilisateurs tant que les
`console.log` de réponses IA, le CORS ouvert et la policy d'auto-promotion admin
ne sont pas corrigés (§ 7).

**Mise en garde sur l'argumentaire** : le BYOK ne doit pas être présenté comme un
levier d'adoption. Pour un enseignant non technicien, créer un compte chez un
fournisseur d'IA et générer une clé est vraisemblablement *plus difficile* que de
payer 3,50 € une fois. `BYOK_REQUIRED` doit rester un plafond appliqué aux
utilisateurs installés, **jamais une porte d'entrée**.

### NO-GO — migration du stockage de la Banque

Étudiée sérieusement (Supabase, Google Drive utilisateur, stockage local,
fichier d'export, R2/B2), puis **abandonnée faute d'objet** : 3,7 Mo pour
l'ensemble des banques. Déplacer les données structurées hors de Supabase
économiserait des **centimes par an** au prix d'une réécriture complète des
quatre banques, de la perte de la recherche SQL et de la RLS.

Corollaire : les chantiers « quotas et rétention » et « sauvegarde Google Drive »
sont **reportés sine die**. Seule subsiste la purge des logs et conversations
RAG, pour un motif RGPD et non volumétrique.

### FAIT — export `.profassist`

Le besoin réel derrière la question du stockage n'était pas économique mais celui
de la **propriété et de la portabilité**. Il est couvert par l'export.

Format retenu : **page HTML autonome**. Une extension propriétaire ou un `.json`
n'est associé à aucune application — l'utilisateur se retrouverait devant un
fichier qu'il ne peut pas ouvrir, et la promesse « repartez avec votre travail »
ne serait pas tenue. Le document HTML s'ouvre d'un double-clic dans tout
navigateur, se lit, se cherche, s'imprime en PDF, et embarque les données brutes
dans un bloc `<script type="application/json">` pour permettre une réimportation.

*Import : à faire dans un lot ultérieur (il écrit en base, donc hors fenêtre de gel).*

### FAIT — sauvegarde automatique

Dump nocturne chiffré AES256, conservé 90 jours en artifact GitHub.
Le plan Supabase Pro (276 €/an) a été **écarté comme disproportionné** au regard
de 71 € de chiffre d'affaires cumulé et de volumes 3 ordres de grandeur sous les
limites du plan gratuit.

### EN COURS — chat et RAG réservés à l'admin

Justification : 3 utilisateurs externes, 0,003 € de consommation totale, aucun
usage depuis des mois, et une fonctionnalité destinée à disparaître. Continuer à
l'exposer à la rentrée reviendrait à promettre un service qu'on va retirer.

Neutralisation de la surface utilisateur, **sans suppression de code ni de
données** : le corpus global de 58 documents construit côté admin est un actif à
préserver, et la décision reste réversible.

Gain associé : les trois difficultés majeures du chantier BYOK disparaissent
(cohérence des embeddings, clé Cohere, fonctions à modèles figés). `rag-chat` et
`rag-ingest` sortent du périmètre BYOK et restent en mode managé sur la clé
plateforme, pour un usage d'une seule personne.

### FAIT — retrait de l'option de génération Mistral

L'avis Mistral d'octobre 2026 annonce le retrait de Mistral Medium 3.5 au
30/04/2027 ; l'option « Mistral Medium » l'appelait par l'alias
`mistral-medium-latest`, sans garantie de redirection. La migrer vers Mistral
Large 4 imposait de modifier et de redéployer 9 Edge Functions, et de tester un
modèle de raisonnement.

Mesure du 01/11/2026 dans `credit_ledger`, depuis l'ouverture du journal
(13/08/2026, rentrée comprise) : **2 opérations Mistral, par un seul compte, le
14/08**, vraisemblablement des essais du sélecteur. Aucun usage réel.

Décision : retrait de l'option côté front (sélecteur, Paramètres, aide, page
d'accueil, pages légales) plutôt que migration — un modèle de moins à surveiller
après la fermeture. Un choix « Mistral » mémorisé dans un navigateur retombe sur
le modèle standard. Réversible par un revert de la PR.

Mistral reste le fournisseur de la dictée (`voxtral-mini-transcribe-3-0`). Les
branches Mistral des Edge Functions restent en place, inutilisées. S'il faut
accepter des clés Mistral dans le BYOK, l'option sera réintroduite sur le modèle
du moment.

---

## 5. Hypothèses invalidées par les mesures

Consignées pour qu'une session future ne les reprenne pas à son compte.

| Hypothèse de départ | Réalité mesurée |
|---|---|
| Le stockage de la Banque est un poste de coût à maîtriser | 3,7 Mo au total — sujet inexistant |
| Un utilisateur pèse 1 à 3 Mo | ~75 Ko — facteur 20 d'écart |
| Un seul utilisateur a jamais utilisé le chat | 6 comptes ; `rag_messages` sous-comptait à cause d'un retour anticipé |
| Le plan Supabase Pro est « l'assurance la moins chère » | 276 €/an contre 71 € de CA cumulé — disproportionné |
| Les acheteurs de l'option Banque à +1 € ont un fondement de remboursement | Ils ont reçu ce qu'ils ont acheté ; le grief est d'équité, pas de non-livraison |
| Arrêter les ventes est urgent (obligations « sans expiration ») | Honorer tous les soldes coûte < 10 € — aucune urgence |
| Le coût IA managé est le problème économique du moment | Quelques euros par an ; le vrai facteur limitant est la conversion (1,8 %) |

**Leçon de méthode** : une requête SQL de trente secondes a écarté plusieurs
semaines de chantier. Mesurer avant de concevoir.

---

## 6. Feuille de route

| Échéance | Jalon |
|---|---|
| août – mi-sept. 2026 | Rentrée. Fenêtre de gel : rien de risqué. Export et sauvegarde livrés. Chat/RAG en admin-only. |
| mi-sept. – déc. 2026 | Lot 0 (hygiène et sécurité, § 7), puis socle BYOK — livré en continu, invisible derrière un drapeau. |
| **11 décembre 2026** | **Retrait de `gpt-5-mini` par OpenAI** (avis du 11/06/2026, remplaçant officiel `gpt-5.6-terra`). Concerne l'option « GPT-5 mini » des Paramètres : 2 opérations du 13/08 au 01/11, toutes de test. Option retirée avec la carte « Modèle IA » des Paramètres (code du 08/11/2026) : le serveur choisit le modèle outil par outil, et un choix mémorisé (GPT-5 mini, Mistral) retombe sur le modèle standard. |
| **14 janvier 2027** | **Retrait de `gpt-4o-mini` et `gpt-4.1-mini` par OpenAI** (avis du 14/10/2026, remplaçant officiel `gpt-6-luna`). Ce sont les modèles par défaut : 100 % de l'usage réel (appréciations et synthèses sur `gpt-4o-mini`, tout le reste sur `gpt-4.1-mini`). Sans bascule avant cette date, toutes les générations échouent. Bascule après tests (paramètres, format de réponse, tokens, qualité), hors conseils de classe ; l'ancien modèle reste disponible jusqu'au 13/01 pour un retour arrière. Dates vérifiées sur la page officielle d'OpenAI le 03/11/2026. **Test du 08/11/2026** (`scripts/tester-modele.mjs`) : Luna refuse `max_tokens` (il faut `max_completion_tokens`) et reçoit sans `temperature` ; textes plus fidèles aux consignes (appréciation : 271 caractères pour 400 demandés, 146 tokens contre 181 pour `gpt-4o-mini`) ; génération longue 2,5 fois plus de tokens (3 291 contre 1 331) et 4 fois plus lente (32 s contre 7,6 s) que `gpt-4.1-mini`, ce qui fera consommer davantage de crédits aux scénarios : à mesurer en usage réel, puis à trancher avant la bascule. Luna essayé en conditions réelles depuis le site lancé en local (option jamais publiée, retirée avec la carte « Modèle IA »). **Premier essai réel (08/11)** : appréciations décevantes, Luna recopiant une phrase de repli imposée par notre prompt (« Aucun critère ne permet d'expliquer clairement ce niveau. »), contradictoire avec la consigne de relier résultats et critères. Prompt corrigé pour Luna seulement et raisonnement désactivé, validés au banc d'essai (`scripts/banc-appreciations.mjs`, 8 cas × 2) : aucune alerte, plus fidèle aux critères que `gpt-4o-mini` (qui invente des causes et se trompe parfois de niveau), 1,7 s, +3,5 % de tokens. Complété le même jour, toujours pour Luna : observations personnelles du professeur reconnues comme des faits (le modèle actuel en omet une partie, la règle anti-invention citant justement « révisions » comme interdite), et importance des critères rendue effective (« Crucial » ne changeait rien au texte ; un critère crucial est désormais nommé clairement et placé au centre). **Bascule décidée le 08/11/2026** pour les deux outils des conseils de classe, validés au banc d'essai : appréciations, puis synthèses deux à trois jours plus tard, sur Luna par défaut (constante `DEFAUT_LUNA`, retour arrière en une ligne jusqu'au 13/01). Synthèses : raisonnement désactivé et consigne de longueur renforcée (dépassement de la limite dans 2 cas sur 18, contre 8 sur 12 avec `gpt-4o-mini`). **Séances, exercices, scénarios et communications restent sur les anciens modèles : à valider au banc d'essai, puis basculer pendant les vacances de Noël.** |
| janvier 2027 | Ouverture du BYOK à tous, **en option** à côté des crédits. Annonce publique de la trajectoire. |
| février 2027 | Observation, accompagnement, aucune contrainte imposée. |
| **1ᵉʳ mars 2027** | **Arrêt de la vente de packs** (annoncé dès janvier). Le remplaçant existe et est éprouvé. |
| **30 avril 2027** | **Retrait de modèles Mistral** (avis d'octobre 2026), BYOK compris. Dictée (`transcribe`) : modèle figé sur `voxtral-mini-transcribe-3-0` (oct. 2026). Option de génération « Mistral Medium » : retirée du front (décision du 01/11/2026, § 4). Reste à supprimer avant cette date les branches Mistral inutilisées des Edge Functions, idéalement avec le socle BYOK qui touche les mêmes fonctions : une valeur `aiModel` inconnue retombe alors sur le modèle par défaut. |
| **début mai 2027** | **Fermeture de la micro-entreprise.** Clôture Stripe. Les soldes acquis restent utilisables. |
| ensuite | ProfAssist gratuit, ~12 €/an. |

### Bascule du 14 janvier 2027 : calendrier (plan du 07/12/2026)

Préparation sans déploiement pendant les conseils de classe (jusqu'au 18/12) :
mesure de l'usage par outil dans `credit_ledger`, code et banc d'essai par outil,
lecture de la qualité par l'exploitant. Puis une bascule à la fois pendant les
vacances, chacune suivie de sa fenêtre d'observation :

| Date | Outil | Fonctions à déployer |
|---|---|---|
| sam. 19/12 | Communications | `communication`, `reply`, `communication-brief`, `communication-revise` |
| mar. 22/12 | Exercices | `exercises` |
| sam. 26/12 | Séances | `lessons` |
| mar. 29/12 | Scénarios | `scenario` |
| sam. 02/01 | Chat documentaire (admin, s'il est conservé) | `rag-chat`, `rag-ingest` |

Une bascule peut glisser jusqu'au 08/01, pas au-delà : la semaine de rentrée
(04 → 13/01) est la seule observation en usage réel avec retour arrière possible.
Après chaque déploiement : une génération réelle, puis contrôle dans
`credit_ledger` (colonne `model` à `gpt-6-luna`, crédits proches de ceux du banc).

Constats qui ont fixé le plan : séances, scénarios, exercices et le module partagé
des communications n'envoyaient pas `reasoning_effort`, si bien que Luna y aurait
raisonné au niveau par défaut (2,5 fois plus de tokens, 4 fois plus de temps) ;
scénarios et communications facturent les tokens réels sans plafond ; aucune
réponse n'est diffusée au fil de l'eau, et une Edge Function est coupée vers 150 s.
Décisions ouvertes : communications déployées en une seule étape, sort du chat
documentaire, plafond du coût des scénarios.

**Communications, banc du 19/12/2026** (`scripts/banc-communications.mjs`,
2 passages × 15 cas sur les 4 fonctions) : 30 réponses exploitables sur 30 pour
chaque variante, aucune tronquée, aucune alerte. GPT-6 Luna sans raisonnement :
+4 % de crédits en moyenne (messages +10 %, tirés par le bilan de commission,
2 336 → 3 087 à 3 407 tokens ; réponses −5 % ; analyse +1 % ; retouches stables),
2,7 s en moyenne contre 3,8 s, 19,4 s au plus. Plus fidèle que gpt-4.1-mini, qui
invente une année et des suites dans le rapport d'incident ; analyse du brouillon
plus pertinente (manques signalés, ton). Niveau `low` : aucun gain visible, +9 %.
Défaut relevé : « Madame la Directrice, » systématique vers la direction, exemple
du prompt pris à la lettre. La bascule ne change pas les coûts au point de modifier
l'aide, qui surestimait déjà messages et retouches avec gpt-4.1-mini.

**Formule d'appel à la direction, corrigée le 19/12/2026** (prompt de
`communication`, avant la bascule) : Principal(e) en collège, Proviseur(e) en lycée,
Directeur/Directrice à l'école primaire seulement ; établissement déduit des
classes citées, **collège par défaut** (choix de l'exploitant) ; les deux genres à
la suite quand le destinataire n'est pas nommé. En production, gpt-4.1-mini écrit
« Madame la Directrice » même à une proviseure nommée. Banc dédié (3 cas
« direction » dont un lycée et un adjoint, contrôles `attendus` et `interdits`) :
9 formules justes sur 9 avec GPT-6 Luna (3 essais), 6 sur 6 avec gpt-4.1-mini
(retour arrière sûr). Coût : environ +230 crédits par courrier à la direction, dus
à la consigne plus longue ; on reste vers le bas de la fourchette de l'aide.

**Usage mesuré** (requête du 19/12/2026 sur `credit_ledger`, 90 jours,
359 générations) : 80 % tournent déjà sur GPT-6 Luna (synthèses 216, appréciations
68). Restent sur gpt-4.1-mini : séances 22 (12 comptes, coût moyen 5 045, collé au
plafond de 5 000 ou 6 000, donc prix inchangé pour l'utilisateur après bascule),
communications 22 (2 comptes au plus ; références : message 1 013, réponse 957,
analyse 1 225, retouche 638), scénarios 6 (5 comptes, moyenne 6 147, sans plafond ;
un essai sur Luna sans `reasoning_effort` : 7 618), exercices 6 (coût fixe 1 000).
Conséquence : l'observation de la bascule des communications verra très peu
d'usages réels ; le contrôle repose sur le banc et sur un essai réel par fonction
le jour du déploiement.

**Séances d'EPS : durées des phases, corrigées le 29/12/2026** (prompt de
`lessons`, partie EPS seule ; déploiement à part, avant la rentrée du 04/01). Le
gabarit fixait l'échauffement à 12-15 min et le retour au calme à 8-10 min, plus
55 % et 20 % de la durée : 65 à 70 min au total pour 1 h, 110 à 115 min pour 2 h
(seule la séance d'1 h 30 tombait juste). gpt-4.1-mini recopie ces valeurs,
fourchettes comprises ; GPT-6 Luna aussi pour 2 h (114 à 115 min), mais rattrape
le dépassement d'1 h ou de 55 min en rognant l'apprentissage moteur (28 min au
lieu des 33 annoncés). Répartition choisie par l'exploitant, arrondie à 5 min :
échauffement 15 % (de 10 à 15 min), situation complexe 20 %, retour au calme 10 %
(de 5 à 10 min), apprentissage moteur = le reste ; 1 h → 10 + 35 + 10 + 5,
2 h → 15 + 70 + 25 + 10. Le détail des phases 1 et 4 suit (3 + 3 + 4 ou
4 + 5 + 6 min ; 2 + 3 ou 5 + 5 min). Prompt des autres matières identique à
l'octet près. Le banc additionne désormais les durées des titres de phase (cas
EPS d'1 h et de 55 min ajoutés, 55 min n'étant pas proposé par le formulaire).
Banc du 29/12 (4 cas EPS, 2 essais) : 16 séances justes sur 16 avec Luna, contre
4 sur 8 avant ; tokens, durée (47 s en moyenne, 56 s au plus) et crédits (plafond
de 5 000) inchangés. Retour arrière sur gpt-4.1-mini : 4 sur 4, contre 0 sur 4.
Seule alerte restante, avant comme après : un schéma de l'espace dessiné avec des
« | » dans un bloc de code, que `convertMarkdownTablesToHtml` prend pour un tableau.

### Extinction du mode managé : elle est automatique

Le système refuse déjà une génération lorsque le solde atteint zéro. Une fois les
ventes arrêtées et les dotations suspendues, le mode managé disparaît **de
lui-même**, compte par compte — sans date couperet ni utilisateur interrompu.

Règle énoncée aux utilisateurs : *« votre solde reste utilisable jusqu'à
épuisement ; au-delà, votre clé personnelle prend le relais »*. Coût total
inférieur à 10 €.

### Reste-à-charge visé

| Poste | Coût annuel |
|---|---|
| Supabase, Netlify, Resend, GitHub | 0 € (paliers gratuits, marge de 3 ordres de grandeur) |
| IA | 0 € (BYOK) |
| Nom de domaine | ~12 € |

---

## 7. Dette technique et risques identifiés

### Lot 0 — assainissement sécurité (état au 18 août 2026)

| Constat | État |
|---|---|
| Réponses IA complètes (noms d'élèves) écrites dans les logs — `generate`, `synthesis` | **✅ réglé** — seules la structure et les longueurs sont journalisées ; fonctions redéployées |
| Policy UPDATE de `profiles` sans restriction de colonne → auto-promotion admin, donc création de codes promo | **✅ réglé** — trigger `trg_block_client_privilege_change` appliqué en production |
| `deleted_users_blacklist` lisible par `anon` : e-mails de comptes supprimés exposés | **✅ réglé** — `anon` révoqué, lecture réservée à `authenticated` ; inscription vérifiée après application |
| Corpus global de l'assistant documentaire lisible sans connexion : 58 documents et 3 944 extraits (`rag_documents`, `rag_chunks`), via des policies `TO public` et les droits par défaut d'`anon` — mesuré le 26/09/2026, les 24 autres tables ne laissant rien passer | **correctif prêt, à appliquer** — migration `20260926_revoke_anon_rag.sql` (`REVOKE ALL … FROM anon`), sans effet pour les utilisateurs connectés ni pour les Edge Functions |
| `deleted_users_blacklist` : e-mails de comptes supprimés conservés sans durée, et crus sans finalité | **partiellement réglé, avec incident (06/09/2026)** — la table a été vidée et son alimentation retirée de `delete_user_account()`, mais sa **suppression a cassé l'inscription** en production (« Database error saving new user »). `public.handle_new_user()`, appelée par le trigger `on_auth_user_created`, la consulte : la finalité existait bien, elle était implémentée côté base et non côté application — la recherche du 18/08 ne couvrait que `src/` et les Edge Functions. Table rétablie vide par `20260906c`. Le garde-fou anti-réinscription est de ce fait **inerte** : arbitrage à trancher, voir ci-dessous |
| **Règle tirée de l'incident du 06/09** : aucun `DROP` d'objet sur ce projet sans inventaire préalable des dépendances **côté base** — `SELECT proname FROM pg_proc WHERE prosrc ILIKE '%<objet>%'` — la recherche dans le dépôt ne voit pas les objets créés depuis le dashboard | **à appliquer systématiquement** |
| `delete_user_account()` supprimait 8 tables sur 14 : scénarios, banque de réponses, documents importés, chunks, conversations et dossiers RAG survivaient à la suppression du compte, ainsi que les fichiers du bucket `rag-documents` | **✅ réglé (06/09/2026)** — fonction réécrite depuis sa définition de production, suppression explicite table par table sans dépendre des cascades, plus le Storage ; `SET search_path` ajouté. Migration `20260906b_fix_delete_user_account.sql` |
| Tentative de correction (`20260906b`) : la suppression de compte est devenue impossible | **annulée (06/09/2026)** — `storage.objects` porte un trigger `protect_objects_delete` BEFORE DELETE **FOR EACH STATEMENT** qui refuse toute suppression SQL directe (ERRCODE 42501, « Use the Storage API instead »). Un trigger STATEMENT se déclenche même sur un DELETE sans ligne concernée : l'échec était systématique. Retour arrière par `20260906d`. Les fichiers doivent passer par l'API Storage, pas par SQL |
| **Règle élargie après l'incident du 06/09** : avant d'écrire pour la première fois dans une table d'un schéma non versionné, recenser ses TRIGGERS autant que ses dépendances — `SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = '<table>'::regclass AND NOT tgisinternal` | **à appliquer systématiquement** |
| Aucun médiateur de la consommation désigné, alors que la vente de tokens à des enseignants relève du B2C (un salarié n'exerce ni activité commerciale ni libérale : c'est un consommateur) | **assumé (06/09/2026)** — adhésion ~15 €/an pour un chiffre d'affaires inférieur. Contrepartie inscrite aux CGV : engagement contractuel de remboursement sous 14 jours (insatisfaction bornée à 30 jours, pour rester dans la fenêtre de remboursement Stripe ; défauts sans limite de temps), plus favorable que le droit légal, qui vise à régler tout litige avant qu'il n'appelle une médiation. Risque résiduel connu : sanction jusqu'à 3 000 €. S'éteint avec l'arrêt des encaissements, prévu avant mai 2027 |
| Fichiers `.backup` exposant le motif « clé API dans le navigateur », README documentant `VITE_OPENAI_API_KEY`, 15 Mo de binaire CLI commité | **✅ réglé** |
| Dépendances `openai` et `gpt3-tokenizer` jamais importées | **✅ retirées**, verrou régénéré dans le même commit |
| `rag-chat` : ni contrôle de solde ni rate-limit avant 5 appels fournisseur | **sans objet** — la fonction est réservée à l'administration depuis le 17/08 |
| CORS `*` codé en dur dans 16 fonctions alors que le helper `ALLOWED_ORIGINS` existe | **reporté** — voir ci-dessous |
| `create-checkout-session` et `verify-payment` : `userId` pris du corps de requête sans vérification du JWT | **reporté** — voir ci-dessous, le correctif naïf casse les paiements |

#### Les deux points restants — clos sans action, après réexamen

Ils étaient d'abord inscrits comme dette de sécurité à traiter. Le réexamen du
18 août, mené en remontant la chaîne jusqu'au **gain réel d'un attaquant**,
conclut qu'aucune intervention n'est justifiée. Consigné ici pour éviter qu'une
session future les rouvre en croyant à une dette non traitée.

**Tunnel de paiement — `userId` non vérifié : aucun chemin vers des crédits
gratuits.** `create-checkout-session` n'écrit jamais dans `profiles` (zéro
occurrence) : elle ne fait que créer une session Stripe. Les crédits ne sont
accordés que par le webhook Stripe, à signature vérifiée cryptographiquement, ou
par `verify-payment`, qui exige `payment_status === 'paid'` **et**
`session.metadata.userId === userId` (403 sinon) ; les deux sont idempotents.
Le seul abus possible consiste donc à payer de sa poche pour créditer le compte
d'un tiers — un cadeau, pas une attaque.

Corriger imposerait une intervention en trois temps sur le tunnel de paiement,
la zone la plus sensible de l'application, pour un défaut sans exploitation
possible, sur une fonctionnalité retirée le 1er mars 2027. **Le risque du
correctif dépasse celui du défaut.**

*Formulation à ne pas reprendre telle quelle : « userId pris du corps de requête
sans vérification du JWT » est exact mais alarmiste hors contexte. C'est un
défaut de propreté architecturale, pas une faille.*

**CORS `*` — non exploitable en l'état.** Les fonctions exigent un jeton de
session conservé en `localStorage`, qu'un site tiers ne peut pas lire : il ne
peut donc pas forger d'appel authentifié, et les appels non authentifiés sont
rejetés. Par ailleurs le helper renvoie `'*'` tant que `ALLOWED_ORIGINS` n'est
pas défini : la conversion serait un no-op strict, pour seize redéploiements de
fonctions. À reconsidérer seulement si une fonction venait à accepter des
requêtes sans jeton de session.

### Incohérences produit

- **`has_bank_access`** : le trigger d'inscription l'accorde à **tous** les
  nouveaux comptes, alors que l'option est vendue +1 €. Et `verify-payment` la
  **révoque** à l'achat d'un pack sans option — un client qui paie perd donc une
  fonction qu'il utilisait. Le verrou n'existe qu'à l'écriture, uniquement côté
  client, et aucune policy RLS ne le vérifie.
- **Dotation d'inscription** : 10 000 crédits ≈ *un* scénario, ou deux séances.
  Hypothèse la plus probable pour expliquer 1,8 % de conversion. Trois chiffres
  contradictoires circulent (10 000 en base, 20 000 dans le JSON-LD, 30 000 sur
  la page d'accueil).
- **Doublon `lessons` / `lessons_bank`** : même contenu stocké deux fois.

### Gouvernance du schéma

- 18 tables sur 29 et 6 fonctions RPC créées hors migrations (dashboard).
- **L'index vectoriel HNSW n'est versionné nulle part** : une reconstruction
  depuis le dépôt donnerait un RAG en scan séquentiel.
- Policies Storage non versionnées.
- Trous de cascade à la suppression de compte ; le nettoyage repose sur la RPC
  `delete_user_account()`, absente du dépôt donc non auditable.
- `rag_messages.user_id` n'est jamais renseigné → lignes orphelines, impossibles
  à purger par utilisateur.
- Un job `pg_cron` « refresh-articles » n'a probablement jamais été désinscrit.

### RGPD — points à faire valider

- Conversations RAG conservées indéfiniment, sans interface de consultation ni
  d'effacement. **Le point le plus urgent.**
- Qualification du flux BYOK (qui est responsable de traitement) et mention en CGU.
- Sort des soldes prépayés à la fermeture de la micro-entreprise.
- Statut du service une fois mis à disposition gratuitement par un particulier.
- Rétention de `consent_logs` et `edge_function_logs`.

*Aucune conclusion juridique n'est formulée ici : ces points relèvent d'un
expert-comptable et, le cas échéant, d'un conseil juridique.*

---

## 8. Questions ouvertes

1. **Dotation d'essai après mai 2027** : la maintenir coûte ~7 €/an et préserve
   le parcours « essayer avant de configurer une clé » ; la supprimer impose une
   clé API dès la première visite. *Recommandation : la maintenir.*
2. **Relever la dotation d'inscription** de 10 000 à 50 000 crédits ? Coût
   ~0,04 € par inscription. Hypothèse la moins chère à tester sur la conversion.
3. **Utilisateurs pénalisés par `has_bank_access`** : requête à passer pour
   identifier ceux qui ont du contenu en banque et l'accès révoqué.
4. **Transmission en logiciel libre** : le dépôt est déjà sous licence MIT. Le
   publier avec une documentation d'auto-hébergement préserverait le travail sans
   créer d'obligation. Voie de sortie à coût nul, préparable à tout moment.

---

## 9. Requêtes de référence

```sql
-- Photo de la Banque : à rejouer après toute intervention, les quatre nombres
-- doivent être stables ou croissants (référence du 17/08 : 83 / 169 / 54 / 8)
select 'appreciations'   as table_, count(*) as lignes, count(distinct user_id) as users from appreciations
union all select 'lessons_bank',    count(*), count(distinct user_id) from lessons_bank
union all select 'scenarios_bank',  count(*), count(distinct user_id) from scenarios_bank
union all select 'chatbot_answers', count(*), count(distinct user_id) from chatbot_answers;

-- Engagement total en crédits prépayés, converti en coût fournisseur réel
select count(*) as comptes, sum(tokens) as credits_en_circulation,
       round(sum(tokens) * 0.88 / 1000000.0, 2) as cout_max_usd_si_tout_consomme
from profiles;

-- Taille réelle par table (la seule mesure qui tranche un débat de volumétrie)
select relname, pg_size_pretty(pg_total_relation_size(c.oid)) as total
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r'
order by pg_total_relation_size(c.oid) desc;

-- Usage réel du chat : via edge_function_logs, JAMAIS via rag_messages (§ 3)
select date_trunc('month', created_at)::date as mois, count(*) as appels, sum(tokens_used) as tokens
from edge_function_logs where function_name = 'rag-chat' group by 1 order by 1;
```
