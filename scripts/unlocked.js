// Secure Profile Lock — registered by the background script only while the profile is
// unlocked.
//
// content.js keeps a new page invisible until it knows the lock state. This script runs right
// after it, before anything is painted, so unlocked browsing never waits for the answer.

if (globalThis.__secureProfileLock) globalThis.__secureProfileLock.unveil();
