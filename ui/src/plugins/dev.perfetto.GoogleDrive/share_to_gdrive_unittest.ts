// Copyright (C) 2026 The Android Open Source Project
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//      http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import {errResult, okResult, type Result} from '../../base/result';
import type {Trace} from '../../public/trace';
import type {
  DriveClient,
  DriveError,
  DriveFilePermission,
  UploadedFile,
  UploadError,
} from './google/drive_client';
import type {AuthError, GoogleOAuthClient} from './google/oauth_client';
import {uploadTraceToGDrive} from './share_to_gdrive';
import type {ShareState} from './views/share_form';

const TOKEN = 'token';
const UPLOADED: UploadedFile = {id: 'file123', resourceKey: 'rk-1'};

interface Outcomes {
  readonly auth?: Result<string, AuthError>;
  readonly upload?: Result<UploadedFile, UploadError>;
  readonly permissions?: Result<ReadonlyArray<DriveFilePermission>, DriveError>;
}

function makeShareState(): ShareState {
  return {
    fileName: 'trace.pftrace',
    location: 'root',
    defaultShareDomains: [],
    applyDefaultShareDomains: false,
    fileId: undefined,
    resourceKey: undefined,
    upload: undefined,
    permissions: undefined,
    loadingPermissions: false,
    error: undefined,
  };
}

function setup(outcomes: Outcomes = {}) {
  const authenticate = vi.fn(async () => outcomes.auth ?? okResult(TOKEN));
  const uploadFile = vi.fn(async () => outcomes.upload ?? okResult(UPLOADED));
  const getPermissions = vi.fn(
    async () => outcomes.permissions ?? okResult([]),
  );
  const getTraceFile = vi.fn(async () => new Blob(['trace']));
  const logEvent = vi.fn();
  const scheduleFullRedraw = vi.fn();
  const share = makeShareState();

  const run = () =>
    uploadTraceToGDrive(
      {
        getTraceFile,
        analytics: {logEvent},
        raf: {scheduleFullRedraw},
      } as unknown as Trace,
      {authenticate} as unknown as GoogleOAuthClient,
      {uploadFile, getPermissions} as unknown as DriveClient,
      share,
    );

  return {run, share, authenticate, uploadFile, logEvent};
}

describe('uploadTraceToGDrive', () => {
  test('logs an analytics event when the upload succeeds', async () => {
    const t = setup();
    await t.run();

    expect(t.share.fileId).toBe(UPLOADED.id);
    expect(t.logEvent).toHaveBeenCalledWith({
      kind: 'action',
      category: 'Trace Actions',
      action: 'Upload trace to Google Drive',
    });
  });

  test('does not log an analytics event when authentication fails', async () => {
    const t = setup({auth: errResult({type: 'popup_closed'})});
    await t.run();

    expect(t.uploadFile).not.toHaveBeenCalled();
    expect(t.logEvent).not.toHaveBeenCalled();
  });

  test('does not log an analytics event when the upload is cancelled', async () => {
    const t = setup({upload: errResult({type: 'cancelled'})});
    await t.run();

    expect(t.logEvent).not.toHaveBeenCalled();
  });

  test('does not log an analytics event when the upload fails', async () => {
    const t = setup({upload: errResult({type: 'error', cause: 'boom'})});
    await t.run();

    expect(t.logEvent).not.toHaveBeenCalled();
  });
});
