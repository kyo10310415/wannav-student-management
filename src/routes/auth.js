import { Hono } from 'hono';
import { query } from '../db/connection.js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { generateTemporaryPassword } from '../security/temporaryPassword.js';
import { validateNewPassword } from '../security/passwordPolicy.js';
import { createLoginThrottle } from '../security/loginThrottle.js';
import { bodyLimit } from 'hono/body-limit';

const app = new Hono();
const loginThrottle = createLoginThrottle();

/**
 * Generate session token
 */
function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Login endpoint
 */
app.post('/login', bodyLimit({ maxSize: 16 * 1024,
  onError: c => c.json({ success: false, error: 'ログイン情報が大きすぎます' }, 413) }), async (c) => {
  let attempt;
  try {
    let body;
    try { body = await c.req.json(); }
    catch { return c.json({ success: false, error: 'ログイン情報が不正です' }, 400); }
    const { email, password } = body || {};
    
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password || email.length > 320) {
      return c.json({
        success: false,
        error: 'メールアドレスとパスワードを入力してください'
      }, 400);
    }
    attempt = loginThrottle.begin(email);
    if (!attempt.allowed) {
      c.header('Retry-After', String(attempt.retryAfterSeconds));
      return c.json({ success: false, error: 'ログインの試行が多すぎます。時間をおいて再試行してください' }, 429);
    }
    
    // Find user by email
    const userResult = await query(
      'SELECT * FROM users WHERE email = $1',
      [email.toLowerCase()]
    );
    
    if (userResult.rows.length === 0) {
      attempt.finish('failure');
      return c.json({
        success: false,
        error: 'メールアドレスまたはパスワードが正しくありません'
      }, 401);
    }
    
    const user = userResult.rows[0];
    
    // Verify password
    const isValidPassword = await bcrypt.compare(password, user.password_hash);
    
    if (!isValidPassword) {
      attempt.finish('failure');
      return c.json({
        success: false,
        error: 'メールアドレスまたはパスワードが正しくありません'
      }, 401);
    }
    
    // Get tutor name from tutors table
    const tutorResult = await query(
      'SELECT tutor_name FROM tutors WHERE LOWER(email) = $1',
      [email.toLowerCase()]
    );
    
    const tutorName = tutorResult.rows.length > 0 ? tutorResult.rows[0].tutor_name : null;
    
    // Create session
    const sessionToken = generateSessionToken();
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days
    
    await query(
      'INSERT INTO sessions (session_token, user_id, expires_at) VALUES ($1, $2, $3)',
      [sessionToken, user.id, expiresAt]
    );
    
    // Update last login
    await query(
      'UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = $1',
      [user.id]
    );
    
    attempt.finish('success');
    return c.json({
      success: true,
      data: {
        sessionToken,
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          tutorName,
          mustChangePassword: user.must_change_password
        }
      }
    });
    
  } catch (error) {
    console.error('Login error:');
    return c.json({
      success: false,
      error: 'ログインに失敗しました'
    }, 500);
  } finally {
    attempt?.finish?.('error');
  }
});

/**
 * Logout endpoint
 */
app.post('/logout', async (c) => {
  try {
    const sessionToken = c.req.header('Authorization')?.replace('Bearer ', '');
    
    if (sessionToken) {
      await query('DELETE FROM sessions WHERE session_token = $1', [sessionToken]);
    }
    
    return c.json({ success: true });
    
  } catch (error) {
    console.error('Logout error:');
    return c.json({
      success: false,
      error: 'ログアウトに失敗しました'
    }, 500);
  }
});

/**
 * Verify session endpoint
 */
app.get('/verify', async (c) => {
  try {
    const sessionToken = c.req.header('Authorization')?.replace('Bearer ', '');
    
    if (!sessionToken) {
      return c.json({
        success: false,
        error: 'セッショントークンがありません'
      }, 401);
    }
    
    // Find session
    const sessionResult = await query(
      'SELECT s.*, u.email, u.role, u.must_change_password FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.session_token = $1 AND s.expires_at > NOW()',
      [sessionToken]
    );
    
    if (sessionResult.rows.length === 0) {
      return c.json({
        success: false,
        error: 'セッションが無効または期限切れです'
      }, 401);
    }
    
    const session = sessionResult.rows[0];
    
    // Get tutor name
    const tutorResult = await query(
      'SELECT tutor_name FROM tutors WHERE LOWER(email) = $1',
      [session.email.toLowerCase()]
    );
    
    const tutorName = tutorResult.rows.length > 0 ? tutorResult.rows[0].tutor_name : null;
    
    return c.json({
      success: true,
      data: {
        user: {
          id: session.user_id,
          email: session.email,
          role: session.role,
          tutorName,
          mustChangePassword: session.must_change_password
        }
      }
    });
    
  } catch (error) {
    console.error('Verify session error:');
    return c.json({
      success: false,
      error: 'セッション検証に失敗しました'
    }, 500);
  }
});

/**
 * Change password endpoint
 */
app.post('/change-password', async (c) => {
  try {
    const sessionToken = c.req.header('Authorization')?.replace('Bearer ', '');
    const { currentPassword, newPassword } = await c.req.json();
    
    if (!sessionToken) {
      return c.json({
        success: false,
        error: '認証が必要です'
      }, 401);
    }
    
    if (!currentPassword || !newPassword) {
      return c.json({
        success: false,
        error: '現在のパスワードと新しいパスワードを入力してください'
      }, 400);
    }
    
    const passwordError = validateNewPassword(newPassword);
    if (passwordError) {
      return c.json({
        success: false,
        error: passwordError
      }, 400);
    }
    
    // Verify session
    const sessionResult = await query(
      'SELECT s.user_id, u.password_hash FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.session_token = $1 AND s.expires_at > NOW()',
      [sessionToken]
    );
    
    if (sessionResult.rows.length === 0) {
      return c.json({
        success: false,
        error: 'セッションが無効です'
      }, 401);
    }
    
    const { user_id, password_hash } = sessionResult.rows[0];
    
    // Verify current password
    const isValidPassword = await bcrypt.compare(currentPassword, password_hash);
    
    if (!isValidPassword) {
      return c.json({
        success: false,
        error: '現在のパスワードが正しくありません'
      }, 401);
    }
    
    // Hash new password
    const newPasswordHash = await bcrypt.hash(newPassword, 10);
    
    // Update password
    await query(
      `WITH updated_user AS (
         UPDATE users
            SET password_hash = $1, must_change_password = FALSE, updated_at = CURRENT_TIMESTAMP
          WHERE id = $2 RETURNING id
       )
       DELETE FROM sessions
        WHERE user_id IN (SELECT id FROM updated_user) AND session_token <> $3`,
      [newPasswordHash, user_id, sessionToken]
    );
    
    return c.json({
      success: true,
      message: 'パスワードを変更しました'
    });
    
  } catch (error) {
    console.error('Change password error:');
    return c.json({
      success: false,
      error: 'パスワード変更に失敗しました'
    }, 500);
  }
});

/**
 * Reset password endpoint (admin only)
 */
app.post('/reset-password', async (c) => {
  try {
    const sessionToken = c.req.header('Authorization')?.replace('Bearer ', '');
    const { userId } = await c.req.json();
    
    if (!sessionToken) {
      return c.json({
        success: false,
        error: '認証が必要です'
      }, 401);
    }
    
    // Verify admin session
    const sessionResult = await query(
      'SELECT s.user_id, u.role FROM sessions s JOIN users u ON s.user_id = u.id WHERE s.session_token = $1 AND s.expires_at > NOW()',
      [sessionToken]
    );
    
    if (sessionResult.rows.length === 0) {
      return c.json({
        success: false,
        error: 'セッションが無効です'
      }, 401);
    }
    
    const { role } = sessionResult.rows[0];
    
    if (role !== 'admin') {
      return c.json({
        success: false,
        error: '管理者権限が必要です'
      }, 403);
    }
    
    // Issue a unique temporary password; keep the next-login change requirement.
    c.header('Cache-Control', 'no-store');
    const temporaryPassword = generateTemporaryPassword();
    const passwordHash = await bcrypt.hash(temporaryPassword, 10);
    
    await query(
      `WITH updated_user AS (
         UPDATE users
            SET password_hash = $1, must_change_password = TRUE, updated_at = CURRENT_TIMESTAMP
          WHERE id = $2
          RETURNING id
       )
       DELETE FROM sessions WHERE user_id IN (SELECT id FROM updated_user)`,
      [passwordHash, userId]
    );
    
    return c.json({
      success: true,
      message: '新しい仮パスワードを発行しました',
      temporaryPassword
    });
    
  } catch (error) {
    console.error('Reset password error:');
    return c.json({
      success: false,
      error: 'パスワードリセットに失敗しました'
    }, 500);
  }
});

// Only the authenticated session and the server clock determine the recorded day.
app.post('/activity', async c => {
  const user = c.get('authenticatedUser');
  if (!user?.id) return c.json({ success: false }, 401);
  try {
    await query(`
      UPDATE users SET last_activity_date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date
      WHERE id = $1 AND (last_activity_date IS NULL
        OR last_activity_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Tokyo')::date)
    `, [user.id]);
    return c.json({ success: true });
  } catch {
    return c.json({ success: false }, 503);
  }
});

export default app;
