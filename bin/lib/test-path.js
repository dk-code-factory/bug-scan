'use strict';

module.exports = new RegExp(
  '(^|/)(tests?|spec|specs|__tests__|testdata|testing|fixtures|test-?utils?|bench(mark)?s?)/|' +
  '(^|/)(test_[^/]+|[^/]+_test|[^/]+_tests|[^/]+\\.test|[^/]+\\.spec|[^/]+Test|[^/]+Tests)\\.[a-z]+$', 'i');
