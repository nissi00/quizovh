import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../exam.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '').replace(/start\(\);\s*$/, '');
const settle = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

function examPage(type, missing = [1]) {
  const fixture = {
    exam:{ exam_type:type, title:'Examen test', code:'EXAM1234', status:'open' },
    attempt:{ id:`attempt-${type}`, expires_at:'2099-01-01T12:00:00Z' },
    questions:Array.from({ length:4 }, (_, index) => ({
      id:`q${index+1}`, position:index+1, body:`Question ${index+1}`, points:1,
      selected_option_ids:missing.includes(index) ? [] : ['a'],
      options:[{ id:'a', label:'A', body:'A' }, { id:'b', label:'B', body:'B' }]
    }))
  };
  const page = { innerHTML:'' };
  const state = { dialog:null, calls:[], confirms:[], alerts:[], selections:new Map(), boxes:new Map(), gates:[], failAnswers:false, remaining:3600, submitted:false };
  const document = {
    body:{ insertAdjacentHTML(_position, html) { state.dialog = { html, remove() { state.dialog = null; } }; } },
    querySelector(selector) {
      if (selector === '#examApp') return page;
      if (selector === '#examSubmitDialog') return state.dialog;
      if (selector === '[data-exam-review-complete]') return state.dialog?.html.includes('data-exam-review-complete') ? state.dialog : null;
      if (selector === '#examReviewContinue') return state.dialog ? { focus() {} } : null;
      if (selector.startsWith('#save-')) {
        if (!state.boxes.has(selector)) state.boxes.set(selector, { textContent:'' });
        return state.boxes.get(selector);
      }
      return null;
    },
    querySelectorAll(selector) {
      const questionId = selector.match(/name="q-(q\d+)"/)?.[1];
      return (state.selections.get(questionId) || []).map(value => ({ value }));
    }
  };
  const context = vm.createContext({
    document, window:{ scrollTo() {} }, fixture, URLSearchParams, location:{ search:'?exam=EXAM1234' }, console,
    setInterval:() => 1, clearInterval() {},
    createSynchronizedClock:() => ({ remainingSeconds:() => state.remaining, markRequest:() => 0, sync() {} }),
    alert:message => state.alerts.push(message), confirm:message => { state.confirms.push(message); return false; },
    fetch:async (path, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null;
      state.calls.push({ path, method:options.method || 'GET', body });
      if (path.endsWith('/answers')) {
        const gate = state.gates.shift();
        if (gate) await gate.promise;
        if (state.failAnswers) return { ok:false, status:503, json:async () => ({ message:'Enregistrement indisponible' }) };
      }
      if (path.endsWith('/submit')) state.submitted = true;
      const payload = path.endsWith('/state')
        ? { ...fixture, attempt:{ ...fixture.attempt, submitted_at:state.submitted || state.remaining<=0 ? '2026-12-01T10:00:00Z' : null } }
        : {};
      return { ok:true, status:200, json:async () => payload };
    }
  });
  vm.runInContext(source, context);
  vm.runInContext('currentState=fixture;currentQuestionIndex=3;renderExam(fixture)', context);
  return {
    context, state, page, fixture,
    value:expression => vm.runInContext(expression, context),
    completionVisible:() => Boolean(state.dialog?.html.includes('data-exam-review-complete')),
    submits:() => state.calls.filter(call => call.path.endsWith('/submit')),
    async beginReview(index = missing[0]) {
      await context.submitExam();
      assert.match(state.dialog.html, /Des questions sont encore sans réponse/);
      context.closeMissingDialog(index);
      await settle();
    },
    async answer(index, options = ['a']) {
      state.selections.set(`q${index+1}`, options);
      context.saveAnswer(`q${index+1}`);
      await context.waitForAnswerSaves();
    }
  };
}

for (const type of ['final', 'experience']) {
  test(`${type}: the last missing answer offers Continue or Finish only on Next`, async () => {
    const exam = examPage(type);
    await exam.beginReview();
    await exam.answer(1);
    assert.equal(exam.completionVisible(), false, 'selecting an answer alone does not interrupt the learner');
    await exam.context.goToExamQuestion(1);
    assert.equal(exam.completionVisible(), true);
    assert.match(exam.state.dialog.html, />Continuer</);
    assert.match(exam.state.dialog.html, />Terminer l’examen</);
    assert.equal(exam.value('currentQuestionIndex'), 1);
    assert.equal(exam.submits().length, 0);
    await exam.context.continueExamReview();
    assert.equal(exam.state.dialog, null);
    assert.equal(exam.value('currentQuestionIndex'), 2);
    await exam.context.goToExamQuestion(1);
    assert.equal(exam.value('currentQuestionIndex'), 3);
    assert.equal(exam.state.dialog, null, 'the prompt does not reappear on subsequent Next clicks');
    await exam.context.submitExam();
    assert.equal(exam.state.confirms.length, 1, 'the existing final confirmation is retained');
    assert.equal(exam.submits().length, 0);
  });

  test(`${type}: Finish from the new dialog uses the existing submission without another confirmation`, async () => {
    const exam = examPage(type);
    await exam.beginReview();
    await exam.answer(1);
    await exam.context.goToExamQuestion(1);
    await exam.context.confirmSubmitExam();
    assert.equal(exam.submits().length, 1);
    assert.deepEqual(exam.submits()[0].body, {});
    assert.equal(exam.state.confirms.length, 0);
    assert.equal(exam.state.dialog, null);
    assert.match(exam.page.innerHTML, /Copie enregistrée/);
  });

  test(`${type}: the first pass, missing-answer warning, Back and question jumps stay unchanged`, async () => {
    const complete = examPage(type, []);
    await complete.context.goToExamQuestionIndex(0);
    await complete.context.goToExamQuestion(1);
    assert.equal(complete.state.dialog, null);
    await complete.context.submitExam();
    assert.equal(complete.state.confirms.length, 1);
    const exam = examPage(type, [1,2]);
    await exam.beginReview();
    await exam.answer(1);
    await exam.context.goToExamQuestion(1);
    assert.equal(exam.state.dialog, null, 'one question is still unanswered');
    await exam.answer(2);
    await exam.context.goToExamQuestion(-1);
    assert.equal(exam.state.dialog, null, 'Back does not trigger the completion prompt');
    await exam.context.goToExamQuestionIndex(2);
    assert.equal(exam.state.dialog, null, 'a direct question jump does not trigger it either');
    await exam.context.goToExamQuestion(1);
    assert.equal(exam.completionVisible(), true);
    assert.equal(exam.submits().length, 0);
  });

  test(`${type}: multiple-choice selection is complete and saved before the prompt`, async () => {
    const exam = examPage(type);
    exam.fixture.questions[1].multiple_answers = true;
    await exam.beginReview();
    await exam.answer(1, ['a']);
    assert.equal(exam.completionVisible(), false);
    await exam.answer(1, ['a','b']);
    assert.equal(exam.completionVisible(), false);
    await exam.context.goToExamQuestion(1);
    assert.equal(exam.completionVisible(), true);
    assert.deepEqual(exam.state.calls.filter(call => call.path.endsWith('/answers')).at(-1).body.option_ids, ['a','b']);
  });

  test(`${type}: completing the last missing question at the end of the exam also offers Continue`, async () => {
    const exam = examPage(type, [3]);
    await exam.beginReview();
    await exam.answer(3);
    await exam.context.submitExam();
    assert.equal(exam.completionVisible(), true);
    await exam.context.continueExamReview();
    assert.equal(exam.value('currentQuestionIndex'), 3);
    assert.equal(exam.state.dialog, null);
  });
}

test('the completion prompt waits for additional answer saves queued while Next is waiting', async () => {
  const exam = examPage('experience');
  await exam.beginReview();
  const first = deferred(), second = deferred();
  exam.state.gates.push(first, second);
  exam.state.selections.set('q2', ['a']);
  exam.context.saveAnswer('q2');
  const next = exam.context.goToExamQuestion(1);
  await settle();
  exam.state.selections.set('q2', ['a','b']);
  exam.context.saveAnswer('q2');
  first.resolve();
  await settle();
  assert.equal(exam.completionVisible(), false);
  assert.equal(exam.value('currentQuestionIndex'), 1);
  second.resolve();
  await next;
  assert.equal(exam.completionVisible(), true);
});

test('a failed answer save cannot produce the new completion prompt; retry can', async () => {
  const exam = examPage('final');
  await exam.beginReview();
  exam.state.failAnswers = true;
  await exam.answer(1);
  await exam.context.goToExamQuestion(1);
  assert.equal(exam.completionVisible(), false);
  assert.equal(exam.submits().length, 0);
  assert.equal(exam.state.boxes.get('#save-q2').textContent, 'Enregistrement indisponible');
  exam.state.failAnswers = false;
  await exam.context.goToExamQuestionIndex(1);
  await exam.answer(1);
  await exam.context.goToExamQuestion(1);
  assert.equal(exam.completionVisible(), true);
});

test('double Next clicks keep the current question under a single completion dialog', async () => {
  const exam = examPage('final');
  await exam.beginReview();
  await exam.answer(1);
  await Promise.all([exam.context.goToExamQuestion(1), exam.context.goToExamQuestion(1)]);
  assert.equal(exam.completionVisible(), true);
  assert.equal(exam.value('currentQuestionIndex'), 1);
  assert.equal(exam.submits().length, 0);
});

test('expired or submitted attempts do not retain the completion prompt', async () => {
  const expired = examPage('final');
  await expired.beginReview();
  await expired.answer(1);
  expired.state.remaining = 0;
  await expired.context.goToExamQuestion(1);
  assert.equal(expired.completionVisible(), false);
  const exam = examPage('experience');
  await exam.beginReview();
  await exam.answer(1);
  await exam.context.goToExamQuestion(1);
  assert.equal(exam.completionVisible(), true);
  exam.context.renderResult({ ...exam.fixture, attempt:{ ...exam.fixture.attempt, submitted_at:'2026-12-01T12:00:00Z' } });
  assert.equal(exam.state.dialog, null);
});
