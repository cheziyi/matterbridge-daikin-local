/**
 * @file vitest/errors.test.ts
 * @description This file contains the tests for the helpers that describe errors.
 * @author Calvin Che
 */

import { DaikinConnectionError, DaikinError } from 'daikin-local-control';

import { getErrorMessage, isUnansweredRequest } from '../src/errors.js';

describe('errors', () => {
  test('should describe any thrown value in one line', () => {
    expect(getErrorMessage(new Error('boom'))).toBe('boom');
    expect(getErrorMessage('plain')).toBe('plain');
  });

  test('should tell a request without an answer from one the adapter refused', () => {
    expect(isUnansweredRequest(new DaikinConnectionError('refused'))).toBe(true);
    expect(isUnansweredRequest(new DaikinError('timed out', 504))).toBe(true);
    expect(isUnansweredRequest(new DaikinError('rsc 503', 503))).toBe(false);
    expect(isUnansweredRequest(new Error('disposed'))).toBe(false);
  });
});
