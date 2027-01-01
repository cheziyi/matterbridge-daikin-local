/**
 * @file src/errors.ts
 * @description This file contains the helpers that describe errors.
 * @author Calvin Che
 * @created 2026-10-13
 * @version 1.0.0
 * @license Apache-2.0
 *
 * Copyright 2026 Calvin Che.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import { DaikinConnectionError, DaikinError } from 'daikin-local-control';

/** The status daikin-local-control gives a request that timed out. */
const timedOutStatusCode = 504;

/**
 * Tell whether a request failed because the adapter did not answer it, so that sending it again can help
 *
 * @param {unknown} error The error of the request.
 * @returns {boolean} True for a connection that was refused or dropped, and for a timeout. False for an error the adapter answered with.
 */
export function isUnansweredRequest(error: unknown): boolean {
  return error instanceof DaikinConnectionError || (error instanceof DaikinError && error.httpStatusCode === timedOutStatusCode);
}

/**
 * Describe an error in one line
 *
 * @param {unknown} error The error.
 * @returns {string} Its message, or its string form when it is not an Error.
 */
export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
