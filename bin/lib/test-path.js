'use strict';

const delimited = /(^|\/)(tests?|specs?|__tests__|testdata|testing|fixtures|test-?utils?|bench(?:es|marks?)?)\/|(^|\/)(?:tests?|specs?|test[_-][^/]+|[^/]+[._-](?:tests?|specs?))\.[a-z]+$/i;
// Undelimited suffixes require a capital T to avoid words like latest and contest.
const suffix = /[^/]+Tests?\.[a-zA-Z]+$/;
module.exports = { test: (file) => delimited.test(file) || suffix.test(file) };
