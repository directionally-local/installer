// A stand-in coding agent: prints AGENT_OK and the dl environment it received, one per line,
// then exits 0. Unset variables print an empty value. No dependencies.
console.log("AGENT_OK");
for (const name of ["DL_HARNESS", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"]) {
  console.log(`${name}=${process.env[name] ?? ""}`);
}
process.exit(0);
