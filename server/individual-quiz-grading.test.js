import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  consolidateParticipants, groupPerformedQuizIds, groupQuizAverage, latestRecord
} from './participant-consolidation.js';
import { normalizeTrainingGroupGrading, weightedGlobalScore } from './training-group-grading.js';
import { certificateScoreSnapshot } from './certificate-score.js';
import { createCertificatesPdf } from './certificate-pdf.js';

const server = fs.readFileSync(new URL('./index.js', import.meta.url), 'utf8');
const calculationSource = ['trainingGroupResults', 'certificateScoreForParticipant'].map(name => {
  const match = server.match(new RegExp(`^async function ${name}\\([\\s\\S]*?^}`, 'm'));
  assert.ok(match, `${name} exists`);
  return match[0];
}).join('\n');

function fixture() {
  const learners = ['a', 'b'].map(id => ({
    id, first_name:id === 'a' ? 'Alice' : 'Bruno', last_name:'Test',
    participant_code:`TS-${id}`, created_at:'2026-12-01', joined_at:'2026-12-01'
  }));
  return {
    group:{ id:'group', status:'finished', passing_score:70 },
    quizzes:Array.from({ length:7 }, (_, index) => ({
      id:`quiz-${index + 1}`, chapter_title:`Chapitre ${index + 1}`, question_count:10
    })),
    learners,
    attempts:learners.flatMap(learner => Array.from({ length:learner.id === 'a' ? 6 : 5 }, (_, index) => ({
      user_id:learner.id, quiz_id:`quiz-${index + 1}`, session_id:`session-${index + 1}`,
      created_at:'2026-12-01T10:00:00Z', correct_count:8
    }))),
    policy:{ include_quizzes:true, quiz_weight:100 },
    certificates:[], final:[], experience:[], practical:[], overrides:[], comments:[], bonuses:[]
  };
}

function calculator(data) {
  const queries = [];
  const context = vm.createContext({
    consolidateParticipants, groupPerformedQuizIds, groupQuizAverage, latestRecord,
    normalizeTrainingGroupGrading, weightedGlobalScore, certificateScoreSnapshot,
    fail:(status, message) => { throw Object.assign(new Error(message), { status }); },
    trainingGroupForStaff:async groupId => { assert.equal(groupId, 'group'); return structuredClone(data.group); },
    pool:{ query:async (sql, values) => {
      assert.match(sql.trim(), /^SELECT\b/, 'calculating results performs no writes');
      queries.push({ sql, values });
      let rows;
      if (sql.includes('FROM chapters c JOIN quizzes q')) rows = data.quizzes;
      else if (sql.includes('FROM training_group_participants tgp JOIN app_users u')) rows = data.learners;
      else if (sql.includes('FROM live_sessions ls JOIN session_participants sp')) rows = data.attempts;
      else if (sql.includes('FROM certificates WHERE training_group_id')) rows = data.certificates;
      else if (sql.includes('FROM training_group_grading WHERE')) rows = [data.policy];
      else if (sql.includes("fe.exam_type='final'")) rows = data.final;
      else if (sql.includes("fe.exam_type='experience'")) rows = data.experience;
      else if (sql.includes('FROM practical_experiences WHERE')) rows = data.practical;
      else if (sql.includes('FROM training_result_overrides WHERE')) rows = data.overrides;
      else if (sql.includes('FROM training_result_comments WHERE')) rows = data.comments;
      else if (sql.includes('FROM training_group_bonus_points WHERE')) rows = data.bonuses.filter(row => row.user_id === values[1]);
      else assert.fail(`Unexpected query: ${sql}`);
      return { rows:structuredClone(rows) };
    } }
  });
  vm.runInContext(calculationSource, context);
  return {
    queries,
    results:() => context.trainingGroupResults('group', { role:'superadmin' }),
    certificate:userId => context.certificateScoreForParticipant('group', userId, { role:'superadmin' })
  };
}

const participant = (results, id) => results.participants.find(learner => learner.id === id);

test('six and five joined quizzes produce independent averages in the group results', async () => {
  const data = fixture();
  const results = await calculator(data).results();
  assert.equal(participant(results, 'a').quiz_score, 80);
  assert.equal(participant(results, 'b').quiz_score, 80);
  assert.equal(participant(results, 'b').global_score, 80);
  assert.equal(participant(results, 'b').eligible, true);
  assert.equal(participant(results, 'b').quiz_scores[5].taken, false);
  assert.equal(participant(results, 'b').quiz_scores[6].taken, false);
  assert.equal(results.performed_quiz_count, 6, 'group activity metadata remains unchanged');
});

test('a joined quiz with zero correct answers stays in the individual average', async () => {
  const data = fixture();
  // The SQL LEFT JOIN returns this row even when no answer has been submitted.
  data.attempts.push({ user_id:'b', quiz_id:'quiz-6', correct_count:0, created_at:'2026-12-01' });
  const learner = participant(await calculator(data).results(), 'b');
  assert.equal(learner.quiz_scores[5].taken, true);
  assert.equal(learner.quiz_scores[5].score, 0);
  assert.equal(learner.quiz_score, 66.67);
  assert.equal(learner.global_score, 66.67);
  assert.equal(learner.eligible, false);
});

test('a manual quiz grade without participation counts only for its own learner', async () => {
  const data = fixture();
  data.overrides.push({ user_id:'b', evaluation_key:'quiz:quiz-7', score_percent:100 });
  const results = await calculator(data).results();
  assert.equal(participant(results, 'a').quiz_score, 80);
  assert.equal(participant(results, 'b').quiz_score, 83.33);
  assert.equal(participant(results, 'b').quiz_scores[6].taken, true);
  assert.equal(participant(results, 'b').quiz_scores[6].score, 100);
  assert.equal(results.performed_quiz_count, 7);
});

test('zero manual grades count and manual corrections still replace automatic grades', async () => {
  const data = fixture();
  data.overrides.push(
    { user_id:'b', evaluation_key:'quiz:quiz-1', score_percent:0 },
    { user_id:'b', evaluation_key:'quiz:quiz-6', score_percent:0 }
  );
  const learner = participant(await calculator(data).results(), 'b');
  assert.equal(learner.quiz_scores[0].calculated_score, 80);
  assert.equal(learner.quiz_scores[0].score, 0);
  assert.equal(learner.quiz_scores[5].taken, true);
  assert.equal(learner.quiz_scores[5].score, 0);
  assert.equal(learner.quiz_score, 53.33);
});

test('no joined quiz or manual quiz grade produces zero, including with another manual evaluation', async () => {
  const data = fixture();
  data.learners.push({ id:'c', first_name:'Clara', last_name:'Test', created_at:'2026-12-01' });
  data.overrides.push({ user_id:'c', evaluation_key:'practice', score_percent:95 });
  const learner = participant(await calculator(data).results(), 'c');
  assert.equal(learner.quiz_score, 0);
  assert.equal(learner.global_score, 0);
  assert.equal(learner.practice_score, 95);
  assert.equal(learner.quiz_scores.some(quiz => quiz.taken), false);
});

test('repeating a quiz counts once and keeps the existing latest-session rule', async () => {
  const data = fixture();
  data.attempts.push({ user_id:'a', quiz_id:'quiz-1', session_id:'retry', correct_count:0, created_at:'2026-12-02' });
  const results = await calculator(data).results();
  assert.equal(participant(results, 'a').quiz_score, 66.67);
  assert.equal(participant(results, 'a').quiz_scores.filter(quiz => quiz.taken).length, 6);
  assert.equal(participant(results, 'b').quiz_score, 80);
});

test('participations across consolidated profiles count once per quiz for the same learner', async () => {
  const data = fixture();
  data.learners.push({ id:'a-duplicate', first_name:' ALICE ', last_name:'TEST', created_at:'2026-12-02' });
  data.attempts.filter(row => row.user_id === 'a' && ['quiz-5', 'quiz-6'].includes(row.quiz_id))
    .forEach(row => { row.user_id = 'a-duplicate'; });
  const results = await calculator(data).results();
  assert.equal(results.participants.length, 2);
  assert.deepEqual(Array.from(participant(results, 'a').profile_ids), ['a', 'a-duplicate']);
  assert.equal(participant(results, 'a').quiz_score, 80);
  assert.equal(participant(results, 'b').quiz_score, 80);
});

function includeOtherEvaluations(data) {
  data.policy = {
    include_quizzes:true, quiz_weight:30, include_practice:true, practice_weight:20,
    include_experience_exam:true, experience_exam_weight:20, include_exam:true, exam_weight:30
  };
  for (const learner of data.learners) {
    data.final.push({ id:'final-exam', user_id:learner.id, score_percent:60, submitted_at:'2026-12-02' });
    data.experience.push({ id:'experience-exam', user_id:learner.id, score_percent:75, submitted_at:'2026-12-02' });
    data.practical.push({ user_id:learner.id, score_total:18, max_total:20, evaluation_count:1 });
  }
}

test('weights and other evaluations are preserved and stored certificates are not rewritten', async () => {
  const data = fixture();
  includeOtherEvaluations(data);
  data.certificates.push({ id:'issued-certificate', user_id:'b', global_score:71, status:'issued', issued_at:'2026-12-01' });
  const results = await calculator(data).results();
  for (const learner of results.participants) {
    assert.equal(learner.quiz_score, 80);
    assert.equal(learner.practice_score, 90);
    assert.equal(learner.experience_exam_score, 75);
    assert.equal(learner.exam_score, 60);
    assert.equal(learner.global_score, 75);
  }
  assert.equal(participant(results, 'b').certificate.global_score, 71);
  assert.equal(participant(results, 'b').certificate.status, 'issued');
  assert.deepEqual(JSON.parse(JSON.stringify(results.policy)), normalizeTrainingGroupGrading(data.policy, 'group'));
});

test('excluding standard quizzes from the barème keeps their contribution at zero', async () => {
  const data = fixture();
  includeOtherEvaluations(data);
  Object.assign(data.policy, { include_quizzes:false, quiz_weight:0, practice_weight:40, experience_exam_weight:30 });
  const results = await calculator(data).results();
  assert.equal(participant(results, 'b').quiz_score, 80);
  assert.equal(participant(results, 'b').global_score, 76.5);
});

test('existing intermediate rounding, bonus, eligibility and PDF score use the individual result', async () => {
  const data = fixture();
  data.learners = data.learners.filter(learner => learner.id === 'b');
  data.quizzes.slice(0, 3).forEach((quiz, index) => { quiz.question_count = [7, 6, 3][index]; });
  data.attempts = [1, 1, 2].map((correct_count, index) => ({
    user_id:'b', quiz_id:`quiz-${index + 1}`, correct_count, created_at:'2026-12-01'
  }));
  includeOtherEvaluations(data);
  data.bonuses.push({ user_id:'b', bonus_points:12.99 });
  const calculation = calculator(data);
  const results = await calculation.results();
  const learner = participant(results, 'b');
  assert.deepEqual(Array.from(learner.quiz_scores.slice(0, 3), quiz => quiz.score), [14.29, 16.67, 66.67]);
  assert.equal(learner.quiz_score, 32.54);
  assert.equal(learner.global_score, 60.76);
  const score = await calculation.certificate('b');
  assert.equal(score.base_global_score, learner.global_score);
  assert.equal(score.quiz_score, learner.quiz_score);
  assert.equal(score.global_score, 73.75);
  assert.equal(score.eligible, true);
  const pdf = createCertificatesPdf([{
    ...score, first_name:'Bruno', last_name:'Test', issued_at:'2026-12-22', start_date:'2026-12-01', end_date:'2026-12-02',
    theme_name:'Formation', group_name:'Groupe', certificate_number:'CERT-TEST', verification_url:'https://example.test/certificate'
  }]).toString('latin1');
  assert.match(pdf, /Score global : 73,8 %/);
  data.bonuses[0].bonus_points = 50;
  assert.equal((await calculation.certificate('b')).global_score, 100, 'the existing 100 percent cap is preserved');
});
