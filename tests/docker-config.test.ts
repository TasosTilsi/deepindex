// The Docker path is optional packaging. These checks keep the files honest: a compose
// service that lost its store volume or a Dockerfile that started running as root would
// still "work" on the machine that built it and fail for everyone else.

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load as yamlLoad } from 'js-yaml';

interface ComposeService {
  build?: string;
  image?: string;
  command?: string[] | string;
  ports?: string[];
  network_mode?: string;
  volumes?: string[];
  environment?: Record<string, string>;
  healthcheck?: { test?: string[] };
  profiles?: string[];
}

const root = process.cwd();

function compose(): {
  name?: string;
  services: Record<string, ComposeService>;
  volumes?: Record<string, unknown>;
} {
  return yamlLoad(readFileSync(join(root, 'compose.yaml'), 'utf8')) as ReturnType<typeof compose>;
}

describe('docker packaging', () => {
  it('defines a dashboard service with the store, model cache and read-only repo mounted', () => {
    const file = compose();
    expect(file.name).toBe('deepindex');
    const serve = file.services.deepindex;
    expect(serve.build).toBe('.');
    // Host networking keeps the dashboard on the host's loopback only.
    expect(serve.network_mode).toBe('host');
    expect(serve.ports).toBeUndefined();
    expect(serve.environment?.DEEPINDEX_MODEL_CACHE_DIR).toBe('/models');
    expect(serve.volumes).toEqual(
      expect.arrayContaining([
        '${DEEPINDEX_REPO:-.}:/repo:ro',
        'deepindex-data:/data',
        'deepindex-models:/models',
      ])
    );
    // The server binds loopback only, in the container too.
    const command = (serve.command as string[]).join(' ');
    expect(command).toContain('--host 127.0.0.1');
    expect(command).not.toContain('--allow-remote');
    expect(serve.healthcheck?.test?.join(' ')).toContain('/api/health');
    expect(file.volumes).toHaveProperty('deepindex-data');
    expect(file.volumes).toHaveProperty('deepindex-models');
  });

  it('defines a one-shot index service behind the tools profile', () => {
    const indexService = compose().services.index;
    expect(indexService).toBeDefined();
    expect(indexService!.profiles).toEqual(['tools']);
    expect((indexService!.command as string[]).join(' ')).toContain('index');
    expect(indexService!.volumes).toEqual(
      expect.arrayContaining(['${DEEPINDEX_REPO:-.}:/repo:ro', 'deepindex-data:/data'])
    );
  });

  it('builds a non-root runtime image with the CLI, dashboard bundle and grammars', () => {
    const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS build');
    expect(dockerfile).toContain('FROM node:22-bookworm-slim AS runtime');
    expect(dockerfile).toContain('USER node');
    expect(dockerfile).toContain('EXPOSE 7352');
    expect(dockerfile).toContain('ENTRYPOINT ["node", "dist/cli.js"]');
    expect(dockerfile).toContain('COPY --from=build /app/dashboard/dist ./dashboard/dist');
    expect(dockerfile).toContain('COPY --from=build /app/.tree-sitter ./.tree-sitter');
    // git is a runtime dependency (history indexing); bind mounts need safe.directory.
    expect(dockerfile).toContain('apt-get install -y --no-install-recommends git');
    expect(dockerfile).toContain("git config --system --add safe.directory '*'");
    // The runtime must copy the already-installed production modules: re-resolving
    // them in the final stage fails to build better-sqlite3 without a toolchain.
    expect(dockerfile).toContain('CI=1 pnpm prune --prod');
    expect(dockerfile).toContain('COPY --from=build /app/node_modules ./node_modules');
    expect(dockerfile).toContain('DEEPINDEX_MODEL_CACHE_DIR=/models');
    // Semantic dependencies stay installed; the image is not the lexical-only variant.
    expect(dockerfile).not.toContain('--no-optional');
  });

  it('keeps heavy and machine-local paths out of the build context', () => {
    const ignore = readFileSync(join(root, '.dockerignore'), 'utf8');
    for (const entry of ['node_modules', 'dist', '.git', '*.db', 'tmp']) {
      expect(ignore.split('\n')).toContain(entry);
    }
    // A host .env or key file in the build directory must not reach the build cache.
    for (const entry of ['.env', '.env.*', '*.pem', '*.key', '*.p12']) {
      expect(ignore.split('\n')).toContain(entry);
    }
  });
});
