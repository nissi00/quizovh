import { createSynchronizedClock } from './synchronized-clock.js';

const app = document.querySelector('#examApp');
const examCode = (new URLSearchParams(location.search).get('exam') || '').trim().toUpperCase();
let currentState = null;
let saveQueue = Promise.resolve();
let clock = null;
let currentQuestionIndex = 0;
let resumeAppliedAttemptId = '';
let showMissingQuestions = false;
let reviewCompletionPending = false;
const failedAnswerSaves = new Set();
const serverClock = createSynchronizedClock();
let pendingPersonalCode = '';
const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[char]));

function shell(body) {
  const examLabel = currentState?.exam?.exam_type === 'experience' ? 'Examen Expérience' : 'Examen final';
  const learner = currentState?.learner;
  const identity = learner
    ? `<span class="exam-connected-as">Connecté·e en tant que <b>${esc(learner.first_name)} ${esc(learner.last_name)}</b></span>`
    : `<small>${examLabel}</small>`;
  app.innerHTML = `<div class="learner-shell animate-in"><header class="learner-header"><span class="learner-brand"><span class="logo brand-logo">TS<img src="/api/branding/logo" alt="Logo de l’organisme"></span><b>Formation</b></span>${identity}</header><main class="exam-main">${body}</main></div>`;
}

async function api(path, options = {}) {
  const response = await fetch(`/api${path}`, { credentials:'same-origin', ...options, headers:{ 'Content-Type':'application/json', ...(options.headers||{}) } });
  const payload = await response.json().catch(() => null);
  if (!response.ok) { const error = new Error(payload?.message || `Erreur (${response.status})`); error.status=response.status; throw error; }
  return payload;
}

function accessChoice() {
  shell(`<div class="login"><p class="eyebrow">Accès individuel</p><h1>Rejoindre l’examen</h1><div class="card participation-choice"><p class="muted">Votre examen n’est pas projeté sur PowerPoint. Vos réponses sont enregistrées individuellement.</p><button class="choice participation-choice-button" onclick="showKnown()"><span class="choice-icon">🔑</span><b>J’ai un code personnel</b><small>Utiliser mon identité de formation</small></button><button class="choice participation-choice-button" onclick="showNew()"><span class="choice-icon">👋</span><b>C’est ma première participation</b><small>Créer une identité</small></button></div></div>`);
}

function privacyAcknowledgements() {
  return `<fieldset class="privacy-acknowledgements"><legend>Protection de vos données</legend><label class="privacy-choice"><input id="dataProcessingInformed" type="checkbox"><span>Je reconnais avoir pris connaissance de la <a href="/api/data-processing-notice.pdf" target="_blank" rel="noopener">notice relative au traitement de mes données personnelles</a>.</span></label><label class="privacy-choice"><input id="privacyPolicyAcknowledged" type="checkbox"><span>Je reconnais avoir pris connaissance de la <a href="/api/privacy-policy.pdf" target="_blank" rel="noopener">Politique de confidentialité</a>.</span></label></fieldset>`;
}

function privacyPayload() {
  const data_processing_informed=document.querySelector('#dataProcessingInformed')?.checked===true;
  const privacy_policy_acknowledged=document.querySelector('#privacyPolicyAcknowledged')?.checked===true;
  if(!data_processing_informed){alert('Confirmez avoir pris connaissance de la notice relative au traitement de vos données personnelles.');return null}
  if(!privacy_policy_acknowledged){alert('Confirmez avoir pris connaissance de la Politique de confidentialité.');return null}
  return{data_processing_informed,privacy_policy_acknowledged};
}

function showPrivacyConfirmation() {
  shell(`<div class="login"><p class="eyebrow">Mise à jour de l’information</p><h1>Protection de vos données</h1><div class="card"><p class="muted">Votre identité a été reconnue sur cet appareil. Confirmez ces deux informations pour accéder à l’examen.</p>${privacyAcknowledgements()}<p><button class="button" onclick="confirmExamPrivacy()">Continuer →</button></p></div></div>`);
}

function showKnown() {
  shell(`<div class="login"><p class="eyebrow">Identité du stagiaire</p><h1>Votre code personnel</h1><div class="card"><label>Code personnel</label><input id="personalCode" class="participant-code-input" maxlength="12" placeholder="TS-8LZJ"><p><button class="button" onclick="joinKnown()">Accéder à l’examen →</button></p><button class="button secondary" onclick="accessChoice()">Retour</button></div></div>`);
}

function showNew() {
  shell(`<div class="login"><p class="eyebrow">Première participation</p><h1>Créer votre identité</h1><div class="card"><label>Prénom</label><input id="firstName" autocomplete="given-name"><label>Nom</label><input id="lastName" autocomplete="family-name">${privacyAcknowledgements()}<p><button class="button" onclick="joinNew()">Accéder à l’examen →</button></p><button class="button secondary" onclick="accessChoice()">Retour</button></div></div>`);
}

function showKnownPrivacyConfirmation(){shell(`<div class="login"><p class="eyebrow">Nouvelle version disponible</p><h1>Protection de vos données</h1><div class="card"><p class="muted">Un des documents a été mis à jour. Prenez connaissance des deux liens pour continuer.</p>${privacyAcknowledgements()}<p><button class="button" onclick="joinKnown(true)">Continuer →</button></p></div></div>`)}

async function joinKnown(confirmPrivacyDocuments=false) {
  const participant_code=document.querySelector('#personalCode')?.value.trim()||pendingPersonalCode;
  if(!participant_code)return alert('Saisissez votre code personnel.');
  const privacy=confirmPrivacyDocuments?privacyPayload():null;if(confirmPrivacyDocuments&&!privacy)return;
  try { await api(`/final-exams/${encodeURIComponent(examCode)}/join`,{method:'POST',body:JSON.stringify({participant_code,...(privacy||{})})});pendingPersonalCode='';await loadState(); }
  catch(error){if(error.status===428){pendingPersonalCode=participant_code;return showKnownPrivacyConfirmation()}alert(error.message)}
}

async function joinNew() {
  const first_name=document.querySelector('#firstName')?.value.trim(),last_name=document.querySelector('#lastName')?.value.trim();
  if(!first_name||!last_name)return alert('Renseignez votre prénom et votre nom.');
  const privacy=privacyPayload();if(!privacy)return;
  try { const joined=await api(`/final-exams/${encodeURIComponent(examCode)}/join`,{method:'POST',body:JSON.stringify({first_name,last_name,...privacy})}); alert(`Conservez votre code personnel : ${joined.learner.participant_code}`); await loadState(); }
  catch(error){alert(error.message)}
}

async function joinRecognized() {
  try { await api(`/final-exams/${encodeURIComponent(examCode)}/join`,{method:'POST',body:'{}'}); await loadState(); }
  catch(error){ if(error.status===428)return showPrivacyConfirmation();if(error.status===401||error.status===400)return accessChoice(); alert(error.message) }
}

async function confirmExamPrivacy(){const privacy=privacyPayload();if(!privacy)return;try{await api(`/final-exams/${encodeURIComponent(examCode)}/join`,{method:'POST',body:JSON.stringify(privacy)});await loadState()}catch(error){alert(error.message)}}

function renderExamIntro(state){clearInterval(clock);resumeAppliedAttemptId='';showMissingQuestions=false;reviewCompletionPending=false;failedAnswerSaves.clear();const instructions=state.exam.instructions||'Chaque choix est enregistré automatiquement. Vous pouvez revenir sur une question tant que le temps n’est pas écoulé.';shell(`<div class="login"><p class="eyebrow">Avant de commencer</p><h1>${esc(state.exam.title)}</h1><div class="card exam-intro-card"><p><b>${esc(state.exam.theme_name)} · ${esc(state.exam.group_name)}</b></p><p>${esc(instructions)}</p><ul><li>Durée : ${Number(state.exam.duration_minutes)} minutes.</li><li>Le chronomètre ne démarre qu’après avoir cliqué sur « Commencer l’examen ».</li><li>Une fois commencé, le temps continue de s’écouler même si vous fermez la page.</li><li>Vos réponses sont enregistrées au fur et à mesure.</li></ul><button id="startExamButton" class="button" type="button" onclick="startExam()">Commencer l’examen →</button></div></div>`)}

async function startExam(){const button=document.querySelector('#startExamButton');if(button){button.disabled=true;button.textContent='Démarrage…'}try{await api(`/final-exams/${encodeURIComponent(examCode)}/start`,{method:'POST',body:'{}'});await loadState()}catch(error){if(button){button.disabled=false;button.textContent='Commencer l’examen →'}alert(error.message)}}

function resumeQuestionIndex(questions, attempt) {
  const exact = questions.findIndex(question => question.id === attempt.last_question_id);
  if (exact >= 0) return exact;
  let lastAnswered = -1;
  questions.forEach((question, index) => { if ((question.selected_option_ids || []).length) lastAnswered = index; });
  return Math.min(Math.max(0, lastAnswered + 1), questions.length - 1);
}

function missingQuestionIndexes() {
  return (currentState?.questions || []).map((question, index) => ({ question, index })).filter(item => !(item.question.selected_option_ids || []).length);
}

function questionMapHtml(questions) {
  if (!showMissingQuestions) return '';
  return `<div id="examQuestionMap" class="exam-question-map" aria-label="Questions de l’examen">${questions.map((question,index)=>{
    const missing=!(question.selected_option_ids||[]).length;
    return `<button type="button" class="question-jump ${missing?'unanswered':''} ${index===currentQuestionIndex?'current':''}" data-question-index="${index}" onclick="goToExamQuestionIndex(${index})" title="${missing?'Question non répondue':'Question répondue'}">Q${index+1}</button>`;
  }).join('')}</div>`;
}

function updateQuestionMap() {
  if (!showMissingQuestions) return;
  (currentState?.questions || []).forEach((question,index) => {
    const button=document.querySelector(`.question-jump[data-question-index="${index}"]`);
    if(!button)return;
    button.classList.toggle('unanswered',!(question.selected_option_ids||[]).length);
  });
}

async function persistProgress(questionId) {
  if (!questionId) return;
  try {
    await api(`/quality/final-exams/${encodeURIComponent(examCode)}/progress`, { method:'PUT', body:JSON.stringify({ question_id:questionId }) });
  } catch (error) {
    if (![401,409].includes(error.status)) console.warn('Progression examen non enregistrée :', error.message);
  }
}

function renderExam(state) {
  currentState=state;
  const attempt=state.attempt;
  if(!attempt)return renderExamIntro(state);
  if(attempt.submitted_at)return renderResult(state);
  const questions=state.questions||[];
  if(!questions.length){shell('<div class="login"><div class="notice">Cet examen ne contient aucune question.</div></div>');return}

  if(resumeAppliedAttemptId!==attempt.id){
    reviewCompletionPending=false;
    failedAnswerSaves.clear();
    currentQuestionIndex=resumeQuestionIndex(questions,attempt);
    resumeAppliedAttemptId=attempt.id;
  }
  currentQuestionIndex=Math.min(Math.max(0,currentQuestionIndex),questions.length-1);
  const question=questions[currentQuestionIndex],answered=questions.filter(item=>(item.selected_option_ids||[]).length).length,isLast=currentQuestionIndex===questions.length-1;

  shell(`<div class="exam-progress card"><div class="exam-progress-copy"><b>Question ${currentQuestionIndex+1}/${questions.length}</b><span>${answered} réponse(s) enregistrée(s) sur ${questions.length}</span></div><div class="exam-progress-status"><div id="examTimer" class="timer"></div><small id="answeredProgress" class="exam-answered">${answered}/${questions.length} répondue(s)</small></div><div class="exam-progress-track"><span style="width:${Math.round((currentQuestionIndex+1)*100/questions.length)}%"></span></div></div>${questionMapHtml(questions)}<article class="card exam-question exam-question-page"><div class="row"><h2>Question ${currentQuestionIndex+1}</h2><span class="tag orange">${Number(question.points)} point(s)</span></div><p class="question">${esc(question.body)}</p><p class="muted">${question.multiple_answers?'Plusieurs réponses sont attendues.':'Une seule réponse est attendue.'}</p><div class="answers">${question.options.map(option=>`<label class="answer"><input type="${question.multiple_answers?'checkbox':'radio'}" name="q-${question.id}" value="${option.id}" ${(question.selected_option_ids||[]).includes(option.id)?'checked':''} onchange="saveAnswer('${question.id}')"><span class="answer-letter">${esc(option.label)}</span><span class="answer-body">${esc(option.body)}</span></label>`).join('')}</div><div id="save-${question.id}" class="exam-save-state">${(question.selected_option_ids||[]).length?'Réponse enregistrée ✓':'Votre choix sera enregistré automatiquement.'}</div></article><nav class="card exam-navigation" aria-label="Navigation entre les questions"><button class="button secondary" type="button" onclick="goToExamQuestion(-1)" ${currentQuestionIndex===0?'disabled':''}>← Retour</button><span>${currentQuestionIndex+1}/${questions.length}</span>${isLast?'<button class="button" type="button" onclick="submitExam()">Terminer l’examen</button>':'<button class="button" type="button" onclick="goToExamQuestion(1)">Suivant →</button>'}</nav>`);
  startTimer(attempt.expires_at);
  void persistProgress(question.id);
}

function startTimer(expiresAt) {
  clearInterval(clock);
  let expiryHandled=false;
  const tick=()=>{const seconds=serverClock.remainingSeconds(expiresAt),minutes=Math.floor(seconds/60),rest=String(seconds%60).padStart(2,'0'),box=document.querySelector('#examTimer');if(box)box.textContent=`${minutes}:${rest}`;if(seconds<=0&&!expiryHandled){expiryHandled=true;clearInterval(clock);loadState()}};
  tick();clock=setInterval(tick,200);
}

function selectedFor(questionId){return [...document.querySelectorAll(`[name="q-${questionId}"]:checked`)].map(input=>input.value)}
function saveAnswer(questionId){const selected=selectedFor(questionId),question=(currentState?.questions||[]).find(item=>item.id===questionId);if(question)question.selected_option_ids=selected;const box=document.querySelector(`#save-${questionId}`);if(box)box.textContent='Enregistrement…';const answered=(currentState?.questions||[]).filter(item=>(item.selected_option_ids||[]).length).length,progress=document.querySelector('#answeredProgress');if(progress)progress.textContent=`${answered}/${currentState.questions.length} répondue(s)`;updateQuestionMap();saveQueue=saveQueue.catch(()=>undefined).then(()=>api(`/final-exams/${encodeURIComponent(examCode)}/answers`,{method:'PUT',body:JSON.stringify({question_id:questionId,option_ids:selected})})).then(()=>{failedAnswerSaves.delete(questionId);const current=document.querySelector(`#save-${questionId}`);if(current)current.textContent='Réponse enregistrée ✓'}).catch(error=>{failedAnswerSaves.add(questionId);const current=document.querySelector(`#save-${questionId}`);if(current)current.textContent=error.message})}

async function waitForAnswerSaves(){let pending;do{pending=saveQueue;await pending.catch(()=>undefined)}while(pending!==saveQueue)}

function offerReviewCompletion(){
  if(document.querySelector('[data-exam-review-complete]'))return true;
  const attempt=currentState?.attempt;
  if(!reviewCompletionPending||failedAnswerSaves.size||missingQuestionIndexes().length||!attempt||attempt.submitted_at||serverClock.remainingSeconds(attempt.expires_at)<=0)return false;
  reviewCompletionPending=false;
  removeSubmitDialog();
  document.body.insertAdjacentHTML('beforeend',`<div id="examSubmitDialog" data-exam-review-complete="true" class="exam-submit-overlay" role="dialog" aria-modal="true" aria-labelledby="examSubmitTitle"><div class="exam-submit-dialog card"><p class="eyebrow">Vérification avant envoi</p><h2 id="examSubmitTitle">Toutes les questions ont une réponse</h2><p>Souhaitez-vous terminer l’examen ou continuer à vérifier vos réponses ?</p><div class="exam-submit-actions"><button id="examReviewContinue" class="button secondary" type="button" onclick="continueExamReview()">Continuer</button><button class="button" type="button" onclick="confirmSubmitExam()">Terminer l’examen</button></div></div></div>`);
  document.querySelector('#examReviewContinue')?.focus();
  return true;
}

async function continueExamReview(){removeSubmitDialog();await goToExamQuestionIndex(currentQuestionIndex+1)}

async function goToExamQuestion(direction){
  if(document.querySelector('[data-exam-review-complete]'))return;
  if(direction>0&&reviewCompletionPending){await waitForAnswerSaves();if(offerReviewCompletion())return}
  await goToExamQuestionIndex(currentQuestionIndex+direction);
}
async function goToExamQuestionIndex(index){await saveQueue.catch(()=>undefined);currentQuestionIndex=Math.min(Math.max(0,index),(currentState?.questions||[]).length-1);renderExam(currentState);window.scrollTo({top:0,behavior:'smooth'})}

function removeSubmitDialog(){document.querySelector('#examSubmitDialog')?.remove()}
function showMissingDialog(missing){removeSubmitDialog();const list=missing.map(({question,index})=>`<li><button type="button" onclick="closeMissingDialog(${index})"><b>Q${index+1}</b> — ${esc(question.body)}</button></li>`).join('');document.body.insertAdjacentHTML('beforeend',`<div id="examSubmitDialog" class="exam-submit-overlay" role="dialog" aria-modal="true" aria-labelledby="examSubmitTitle"><div class="exam-submit-dialog card"><p class="eyebrow">Vérification avant envoi</p><h2 id="examSubmitTitle">Des questions sont encore sans réponse</h2><p>Vous pouvez terminer l’examen sans répondre à toutes les questions, mais les questions suivantes compteront pour 0 :</p><ul class="exam-missing-list">${list}</ul><div class="exam-submit-actions"><button class="button secondary" type="button" onclick="closeMissingDialog(${missing[0]?.index??0})">Revenir aux questions</button><button class="button danger" type="button" onclick="confirmSubmitExam()">Terminer quand même</button></div></div></div>`)}
function closeMissingDialog(index){removeSubmitDialog();if(Number.isInteger(index))void goToExamQuestionIndex(index)}

async function confirmSubmitExam(){removeSubmitDialog();try{await saveQueue;await api(`/final-exams/${encodeURIComponent(examCode)}/submit`,{method:'POST',body:'{}'});showMissingQuestions=false;await loadState()}catch(error){alert(error.message)}}

async function submitExam(event){event?.preventDefault?.();await (reviewCompletionPending?waitForAnswerSaves():saveQueue.catch(()=>undefined));if(offerReviewCompletion())return;const missing=missingQuestionIndexes(),attempt=currentState?.attempt;if(missing.length&&attempt&&serverClock.remainingSeconds(attempt.expires_at)>0){showMissingQuestions=true;reviewCompletionPending=true;renderExam(currentState);showMissingDialog(missing);return}const total=currentState?.questions?.length||0;if(!confirm(`Terminer définitivement l’examen ?\n\n${total} question(s) ont été vérifiées.`))return;await confirmSubmitExam()}

function renderResult(state){clearInterval(clock);resumeAppliedAttemptId='';showMissingQuestions=false;reviewCompletionPending=false;failedAnswerSaves.clear();document.querySelector('[data-exam-review-complete]')?.remove();shell(`<div class="login center"><p class="eyebrow">Examen terminé</p><div class="card exam-result-card"><span class="exam-result-icon">✓</span><h1>Copie enregistrée</h1><p class="score-final">Votre note : <b>${Number(state.attempt.score_percent||0).toFixed(1).replace('.',',')} %</b><span>${Number(state.attempt.score_points||0)} point(s) obtenu(s)</span></p><p class="muted">Ce résultat sera intégré au score global selon le barème défini par l’instructeur.</p></div></div>`)}

async function loadState(){const requestStartedAt=serverClock.markRequest();try{const state=await api(`/final-exams/${encodeURIComponent(examCode)}/state`);if(state?.server_now)serverClock.sync(state.server_now,requestStartedAt);renderExam(state)}catch(error){if(error.status===401||error.status===404)return joinRecognized();shell(`<div class="login"><div class="notice">${esc(error.message)}</div></div>`)}}
async function start(){if(!examCode){shell('<div class="login"><div class="notice">Lien d’examen incomplet.</div></div>');return}try{await loadState()}catch{accessChoice()}}

Object.assign(window,{accessChoice,showKnown,showNew,joinKnown,joinNew,confirmExamPrivacy,startExam,saveAnswer,goToExamQuestion,goToExamQuestionIndex,submitExam,closeMissingDialog,confirmSubmitExam,continueExamReview});
start();
