import test from 'node:test';
import assert from 'node:assert/strict';
import { processingFailureCode, failureMessage } from '../src/downloads/errors.ts';
test('HTTP refusal survives the worker boundary without leaking a source URL',()=>{
 assert.equal(processingFailureCode(new Error('download-http:410')),'download-media-http-410');
 assert.match(failureMessage('download-media-http-410')!,/HTTP 410/);
 assert.equal(processingFailureCode(new Error('https://private.test/source?token=secret')),'download-processing-failed');
});
