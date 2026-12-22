/** Allowlist for trusted fixture subprocesses. This is NOT an OS sandbox. */
export function testEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    LANG: 'en_US.UTF-8',
    PYTHONDONTWRITEBYTECODE: '1',
    PYTEST_DISABLE_PLUGIN_AUTOLOAD: '1',
    OMEGA_TELEMETRY: '0',
    OMEGA_FI_TRACING: 'off',
    DO_NOT_TRACK: '1',
  };
}
