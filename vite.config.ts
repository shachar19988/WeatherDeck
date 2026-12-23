import { execFileSync } from 'node:child_process';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Which build you are looking at, shown in Preferences.
 *
 * A screenshot of a bug is only useful if the version in it is known. Without
 * this, "it still happens" and "you are still on the old APK" look identical
 * from the outside, and the wrong one gets debugged.
 */
function buildStamp() {
  // On a pull_request run the checkout is GitHub's generated merge commit,
  // whose hash exists nowhere else — reporting it would name a build that
  // cannot be looked up. Its second parent is the branch head, which can.
  for (const revision of ['HEAD^2', 'HEAD']) {
    try {
      // No shell, so this works the same on Windows, where /dev/null is not a file.
      return execFileSync('git', ['rev-parse', '--short', '--verify', revision],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      // Not a merge commit, or no git here: try the next one.
    }
  }
  return 'unknown';
}

// Absolute base: the Android wrapper serves dist/ over its own https origin
// (see MainActivity), so root-relative URLs resolve there exactly as on the web
// and the service worker gets a real scope.
export default defineConfig({
  base: '/',
  plugins: [react()],
  define: {
    __BUILD__: JSON.stringify(`${buildStamp()} · ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`),
  },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022' },
});
