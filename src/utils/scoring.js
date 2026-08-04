const roundScore = (value) => Math.round((value + Number.EPSILON) * 100) / 100;
const { simplifyImportedDateOption } = require('./questionOptionRepair');

const canonicalAnswer = (value) => simplifyImportedDateOption(value).replace(/^(\d{1,2})\/(\d{1,2})$/, '$1-$2').toLowerCase();

const answersMatch = (given, correct) => canonicalAnswer(given) === canonicalAnswer(correct);

// Coding test-case comparison: trims surrounding whitespace (trailing newline
// differences are noise, not a correctness signal) but stays case- and
// space-sensitive otherwise, matching typical online-judge behavior.
const codeOutputMatches = (actual, expected) => String(actual ?? '').trim() === String(expected ?? '').trim();

// Descriptive questions are free-text essay answers with no single correct
// value, so they're always excluded from auto-scoring. Coding questions are
// scored all-or-nothing from `codingResults` (passedCount/totalCount per
// question, populated by running submitted code against test cases either at
// Run-time or by the post-submission evaluation worker) — until evaluated,
// a Coding question contributes 0, never a wrong-answer penalty.
const scoreAttemptSnapshot = (questions, answers, {
  negativeMarking = false, negativeMarkingRate = 0.25, codingResults = {},
} = {}) => {
  const total = questions.reduce((score, question) => {
    if (question.type === 'Descriptive') return score;
    if (question.type === 'Coding') {
      const result = codingResults[question.id];
      if (!result || !result.totalCount) return score;
      return result.passedCount === result.totalCount ? score + question.marks : score;
    }
    const given = answers[question.id];
    if (given === undefined || given === null || given === '') return score;
    if (answersMatch(given, question.correctAnswer)) return score + question.marks;
    return negativeMarking ? score - (question.marks * negativeMarkingRate) : score;
  }, 0);
  return roundScore(total);
};

module.exports = { answersMatch, canonicalAnswer, codeOutputMatches, scoreAttemptSnapshot };
