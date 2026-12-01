/*
 * Copyright 2020 Google LLC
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

import * as core from '@actions/core';
import { PredefinedAcl, UploadOptions } from '@google-cloud/storage';
import {
  errorMessage,
  isPinnedToHead,
  parseBoolean,
  parseGcloudIgnore,
  pinnedToHeadWarning,
  toPosixPath,
} from '@google-github-actions/actions-utils';
import ignore from 'ignore';

import * as path from 'path';

import { Client } from './client';
import { parseHeadersInput } from './headers';
import {
  absoluteRootAndComputedGlob,
  deepClone,
  parseBucketNameAndPrefix,
  expandGlob,
} from './util';

const NO_FILES_WARNING =
  `There are no files to upload! Make sure the workflow uses the "checkout"` +
  `step before uploading files:\n` +
  `\n` +
  `    - uses: 'actions/checkout@v4'\n` +
  `    # ...\n` +
  `    - uses: 'google-github-actions/upload-cloud-storage@v3'\n` +
  `\n` +
  `Check that the "path" points to a valid destination on disk, relative to ` +
  `the GitHub Workspace. Make sure your files are not being ignored via a ` +
  `.gcloudignore file in the repository.`;

export async function run(): Promise<void> {
  try {
    // Warn if pinned to HEAD
    if (isPinnedToHead()) {
      core.warning(pinnedToHeadWarning('v0'));
    }

    // Google Cloud inputs
    const projectID = core.getInput('project_id');
    const universe = core.getInput('universe') || 'googleapis.com';

    // GCS inputs
    const root = core.getInput('path', { required: true });
    const destination = core.getInput('destination', { required: true });
    const gzip = parseBoolean(core.getInput('gzip'));
    const resumable = parseBoolean(core.getInput('resumable'));
    const includeParent = parseBoolean(core.getInput('parent'));
    const glob = core.getInput('glob');
    const concurrency = Number(core.getInput('concurrency'));
    const predefinedAclInput = core.getInput('predefinedAcl');
    const predefinedAcl =
      predefinedAclInput === '' ? undefined : (predefinedAclInput as PredefinedAcl);
    const headersInput = core.getInput('headers');
    const gcloudIgnorePath = core.getInput('gcloudignore_path') || '.gcloudignore';
    const processGcloudIgnore = parseBoolean(core.getInput('process_gcloudignore'));
    const metadata = headersInput === '' ? {} : parseHeadersInput(headersInput);

    // Compute the absolute root and compute the glob.
    const [absoluteRoot, computedGlob, rootIsDir] = await absoluteRootAndComputedGlob(root, glob);
    core.debug(`Computed absoluteRoot from "${root}" to "${absoluteRoot}" (isDir: ${rootIsDir})`);
    core.debug(`Computed computedGlob from "${glob}" to "${computedGlob}"`);

    // Build complete file list.
    const files = await expandGlob(absoluteRoot, computedGlob);
    core.debug(`Found ${files.length} files: ${JSON.stringify(files)}`);

    // Process ignores:
    //
    // - Find ignore file
    // - Format all files to be posix relative to input.path
    // - Filter out items that match
    if (processGcloudIgnore) {
      core.debug(`Processing gcloudignore at ${gcloudIgnorePath}`);

      const ignores = ignore();

      // Look for a .gcloudignore in the repository root.
      const githubWorkspace = process.env.GITHUB_WORKSPACE;
      if (githubWorkspace) {
        const gcloudIgnorePathAbs = path.join(githubWorkspace, gcloudIgnorePath);
        const ignoreList = await parseGcloudIgnore(gcloudIgnorePathAbs);

        if (ignoreList && ignoreList.length) {
          core.debug(`Using .gcloudignore at: ${gcloudIgnorePathAbs}`);
          core.debug(`Parsed ignore list: ${JSON.stringify(ignoreList)}`);

          ignores.add(ignoreList);
        } else {
          core.warning(
            `The "process_gcloudignore" option is true, but no .gcloudignore ` +
              `file was found. If you do not intend to process a ` +
              `gcloudignore file, set "process_gcloudignore" to false.`,
          );
        }

        for (let i = 0; i < files.length; i++) {
          // The ignore file is relative to the repository root, so the value
          // we test has to be as well. Building it from "root" breaks when
          // "path" is absolute, because "ignore" rejects absolute paths.
          const rel = path.relative(githubWorkspace, path.resolve(absoluteRoot, files[i]));
          if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) {
            core.error(
              `Ignoring ${files[i]} because it is outside of $GITHUB_WORKSPACE and ` +
                `cannot be matched against ${gcloudIgnorePath}`,
            );
            files.splice(i, 1);
            i--;
            continue;
          }

          const name = toPosixPath(rel);
          if (ignores.ignores(name)) {
            core.debug(`Ignoring ${name} because of ignore file`);
            files.splice(i, 1);
            i--;
          }
        }
      } else {
        core.warning(
          `The "process_gcloudignore" option is true, but $GITHUB_WORKSPACE ` +
            `is not set. Did you forget to use "actions/checkout" before ` +
            `this step? If you do not intend to process a gcloudignore file, ` +
            `set "process_gcloudignore" to false.`,
        );
      }
    }

    core.debug(`Uploading ${files.length} files: ${JSON.stringify(files)}`);

    // Emit a helpful warning in case people specify the wrong directory.
    if (files.length === 0) {
      core.warning(NO_FILES_WARNING);
    }

    // Compute the bucket and prefix.
    const [bucket, prefix] = parseBucketNameAndPrefix(destination);
    core.debug(`Computed bucket as "${bucket}"`);
    core.debug(`Computed prefix as "${prefix}"`);

    // Compute the list of file destinations in the bucket based on given
    // parameters.
    const destinations = Client.computeDestinations({
      givenRoot: root,
      absoluteRoot: absoluteRoot,
      files: files,
      prefix: prefix,

      // Only include the parent if the given root was a directory. Without
      // this, uploading a single object will cause the object to be nested in
      // its own name: google-github-actions/upload-cloud-storage#259.
      includeParent: includeParent && rootIsDir,
    });

    // Create the client and upload files.
    core.startGroup('Upload files');
    const client = await Client.build({
      projectID: projectID,
      universe: universe,
    });
    const uploadResponses = await client.upload({
      bucket: bucket,
      files: destinations,
      concurrency: concurrency,
      metadata: metadata,
      gzip: gzip,
      resumable: resumable,
      predefinedAcl: predefinedAcl,

      onUploadObject: (source: string, destination: string, opts: UploadOptions) => {
        core.info(`Uploading ${source} to gs://${destination}`);

        if (core.isDebug()) {
          const data = deepClone(opts) as Record<string, unknown>;
          data['ts'] = Date.now();
          data['source'] = source;
          data['destination'] = destination;
          core.debug(`Uploading: ${JSON.stringify(data)}`);
        }
      },
    });
    core.endGroup();

    core.setOutput('uploaded', uploadResponses.join(','));
  } catch (err) {
    const msg = errorMessage(err);
    core.setFailed(`google-github-actions/upload-cloud-storage failed with: ${msg}`);
  }
}

// Execute this as the entrypoint when requested.
if (require.main === module) {
  run();
}
