let pendingUserActivity = null;
let activityUserId = null;
let activityRetryAt = 0;

function recordUserActivity() {
  if (!sessionToken || !currentUser?.id || currentUser.mustChangePassword) return;
  const id = currentUser.id;
  const now = Date.now();
  if (activityUserId === id && (pendingUserActivity || now < activityRetryAt)) return;

  activityUserId = id;
  const day = 86400000;
  const jst = 9 * 3600000;
  const nextMidnight = (Math.floor((now + jst) / day) + 1) * day - jst;
  const request = axios.post(API_BASE + '/api/auth/activity', null, { timeout: 5000 })
    .then(() => {
      if (pendingUserActivity === request) activityRetryAt = nextMidnight;
    })
    .catch(() => {
      // A failed activity update must not interrupt the user's work.
      if (pendingUserActivity === request) activityRetryAt = Math.min(now + 60000, nextMidnight);
    })
    .finally(() => {
      if (pendingUserActivity === request) pendingUserActivity = null;
    });
  pendingUserActivity = request;
}

for (const type of ['click', 'keydown', 'input', 'change', 'wheel', 'touchmove']) {
  document.addEventListener(type, event => {
    if (event.isTrusted) recordUserActivity();
  }, { capture: true, passive: true });
}
