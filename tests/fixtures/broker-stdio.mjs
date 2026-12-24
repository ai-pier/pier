import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const emit = (state, delta) => console.log(JSON.stringify({ state, delta }));
let turn;
let approvalPending = false;
let questionPending = false;
// The test opens this gate only after the old daemon exits. The native process
// owns both the unacknowledged prompt and the subsequent approval/question.
process.on('SIGUSR1', () => {
  emit('idle', 'offline-done');
});
process.on('SIGUSR2', () => {
  if (turn === 'send') {
    approvalPending = true;
    emit('waiting-approval', 'offline|');
  } else {
    emit('idle', 'accepted');
  }
});
for await (const line of createInterface({ input: process.stdin })) {
  const { method, requestId, key, decision, answers } = JSON.parse(line);
  appendFileSync(process.argv[2], JSON.stringify({ pid: process.pid, method, requestId }) + '\n');
  if (method === 'decideApproval') {
    if (!approvalPending || key !== 'approve' || decision !== 'accept') process.exit(2);
    approvalPending = false;
    questionPending = true;
    emit('waiting-input', 'approved|');
  } else if (method === 'answerQuestion') {
    if (!questionPending || key !== 'question' || answers.name[0] !== 'Pier') process.exit(3);
    questionPending = false;
    emit('idle', 'done');
  } else {
    turn = method;
    emit('running', method === 'send' ? 'before|' : undefined);
  }
}
