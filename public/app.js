// API Base URL
const API_BASE = '';

// Authentication state
let currentUser = null; // { id, email, role, tutorName, mustChangePassword }
let sessionToken = localStorage.getItem('sessionToken') || null;

// Attach credentials only to this application's API, never third-party URLs.
function isOwnApi(url) {
  try {
    const parsed = new URL(url, window.location.href);
    return parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/');
  } catch { return false; }
}
axios.interceptors.request.use(config => {
  const base = new URL(config.baseURL || window.location.href, window.location.href);
  const url = new URL(config.url || '', base);
  if (sessionToken && isOwnApi(url.href)) {
    config.headers = config.headers || {};
    config.headers.Authorization = `Bearer ${sessionToken}`;
  }
  return config;
});
axios.interceptors.response.use(response => response, error => {
  let requestUrl;
  try {
    const base = new URL(error.config?.baseURL || window.location.href, window.location.href);
    requestUrl = new URL(error.config?.url || '', base);
  } catch { /* Keep the original rejection when the request URL is invalid. */ }
  const headers = error.config?.headers;
  const authorization = typeof headers?.get === 'function' ? headers.get('Authorization') :
    Object.entries(headers || {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  if (error.response?.status === 401 && sessionToken && authorization === `Bearer ${sessionToken}` &&
      requestUrl && isOwnApi(requestUrl.href) && !requestUrl.pathname.includes('/api/auth/login')) {
    sessionToken = null;
    currentUser = null;
    localStorage.removeItem('sessionToken');
    showLoginPage();
  }
  return Promise.reject(error);
});
const browserFetch = window.fetch.bind(window);
window.fetch = async (input, options = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  if (!sessionToken || !isOwnApi(url)) return browserFetch(input, options);
  const requestToken = sessionToken;
  const headers = new Headers(options.headers || (input instanceof Request ? input.headers : undefined));
  headers.set('Authorization', `Bearer ${requestToken}`);
  const response = await browserFetch(input, { ...options, headers });
  if (response.status === 401 && sessionToken === requestToken && !new URL(url, window.location.href).pathname.startsWith('/api/auth/')) {
    sessionToken = null;
    currentUser = null;
    localStorage.removeItem('sessionToken');
    showLoginPage();
  }
  return response;
};

// State
let students = [];
let tutors = [];
let satisfactionData = {}; // tutor employee_id (legacy: tutor_name) -> monthly satisfaction data
let npsByMonth = {}; // YYYY/M -> { score, count }
let tutorNpsChart = null;
let satisfactionDataCacheError = false; // Google API障害時にtrueになる
let satisfactionLessonCompletionByMonth = {}; // YYYY/M -> 実施済み生徒ID、または過去月の集計人数
let tutorMonthlyStats = { byEmployeeId: {}, rescheduleByName: {} }; // Monthly helper/reschedule counts
let tutorWeeklySnapshotData = {}; // notion_name -> snapshot (前週スナップショット)
let lessonStats = {};
let lessonDates = {}; // student_id -> [dates]
let lessonReportStatusLoadId = 0;
let lessonReportStatus = {}; // { student_id-lesson_date: report_data }
let cachedNotionUrls = {}; // student_id -> notion_url
let currentMonth = new Date();
let selectedTutor = 'all';
let reservationCountFilter = 'all'; // 'all', 'above2', 'below2'
let selectedTeam = 'all'; // チームフィルター用
let { year: selectedTutorYear, month: selectedTutorMonth } = getJstDateParts();
let currentTab = 'active'; // 'active', 'preparing', 'suspended', 'graduated', 'cancelled', 'today'
let activeSubTab = 'lesson'; // 'lesson', 'pro', 'permanent', 'enrolled', 'entry' (for active tab only)
let currentPage = 'today'; // 'reservations', 'students', 'tutors', 'today', 'helpers', 'schedules', 'users', 'extensions', 'lesson-reports', 'daily-reports'
let funnelSelectedYear = getJstDateParts().year;
let funnelSelectedMonth = getJstDateParts().month;
let funnelData = null;
let funnelWarnings = [];
let schedules = []; // Tutor schedules data
let pendingRequests = []; // Pending absence requests

// Daily reports state
let dailyReportTutors = [];       // アクティブTutor＋最新日報日
let dailyReportHistory = null;    // 表示中の日報履歴 { tutorId, tutorName, reports, total, offset }
let dailyReportViewTutorId = null;
let dailyReportReminderEnabled = true; // 通知トグル状態

// Current authenticated tutor (for absence requests) - kept for backward compatibility
let currentTutorEmail = null;
let currentTutorName = null;

// Extension management data
let extensionTutorStats = [];
let selectedExtensionTutor = null; // For badge display

// Schedule filters
let selectedScheduleYear = new Date().getFullYear();
let selectedScheduleMonth = new Date().getMonth() + 1; // 1-12
let selectedKeyword = 'all'; // all, ロープレ, 1on1, チームMTG, チーム研修, 全Tutor MTG
let selectedDateRange = 'all'; // all, this_week, next_week, this_month, next_month
let selectedLeader = 'all'; // all or tutor_name
let selectedAttendee = 'all'; // all or tutor_name
let scheduleViewMode = 'list'; // list or calendar
let scheduleTab = 'confirmed'; // confirmed (受理済み) or pending (申請中)

// Column filters and sort state for student management page
let columnFilters = {}; // { columnName: selectedValue }
let sortColumn = null; // Current sort column name
let sortDirection = 'asc'; // 'asc' or 'desc'
let studentSearchQuery = ''; // 生徒名・学籍番号の横断検索ワード

// Debug flag for lesson reports (can be toggled in console)
window.debugLessonReport = false;

// Helper function to format YouTube URL
function formatYouTubeUrl(youtubeId) {
  if (!youtubeId) return null;
  
  // Remove whitespace
  youtubeId = youtubeId.trim();
  
  // If already a full URL, return as-is
  if (youtubeId.startsWith('http://') || youtubeId.startsWith('https://')) {
    return youtubeId;
  }
  
  // If starts with @, use handle format
  if (youtubeId.startsWith('@')) {
    return `https://www.youtube.com/${youtubeId}`;
  }
  
  // If starts with UC (channel ID), use channel format
  if (youtubeId.startsWith('UC')) {
    return `https://www.youtube.com/channel/${youtubeId}`;
  }
  
  // Otherwise, assume it's a handle without @
  return `https://www.youtube.com/@${youtubeId}`;
}

// Helper function to format X (Twitter) URL
function formatXUrl(xId) {
  if (!xId) return null;
  
  // Remove whitespace
  xId = xId.trim();
  
  // If already a full URL, return as-is
  if (xId.startsWith('http://') || xId.startsWith('https://')) {
    return xId;
  }
  
  // Remove @ if present
  if (xId.startsWith('@')) {
    xId = xId.substring(1);
  }
  
  // Return formatted URL
  return `https://x.com/${xId}`;
}

function getStudentTextType(textType) {
  return textType === '新' ? '新' : '旧';
}

function renderStudentTextTypeBadge(textType) {
  const normalizedType = getStudentTextType(textType);
  const colorClass = normalizedType === '新'
    ? 'bg-blue-100 text-blue-700'
    : 'bg-gray-100 text-gray-600';

  return `<span class="inline-flex items-center justify-center min-w-8 px-2 py-1 rounded-full text-xs font-bold ${colorClass}">${normalizedType}</span>`;
}

// Initialize app
document.addEventListener('DOMContentLoaded', async () => {
  // Verify session
  const isAuthenticated = await verifySession();
  
  if (!isAuthenticated) {
    showLoginPage();
    return;
  }
  
  // Check URL hash for direct navigation
  const hash = window.location.hash.substring(1); // Remove '#'
  if (hash === 'helpers') {
    currentPage = 'helpers';
  } else if (hash === 'students') {
    currentPage = 'students';
  } else if (hash === 'reservations') {
    currentPage = 'reservations';
  } else if (hash === 'tutors') {
    currentPage = 'tutors';
  } else if (hash === 'schedules') {
    currentPage = 'schedules';
  } else if (hash === 'users') {
    currentPage = 'users';
  } else if (hash === 'extensions') {
    currentPage = 'extensions';
  } else if (hash === 'database') {
    currentPage = 'database';
  } else if (hash === 'funnel' && (currentUser?.role === 'admin' || currentUser?.role === 'leader')) {
    currentPage = 'funnel';
  } else if (hash === 'extension-review' && currentUser?.role === 'admin') {
    currentPage = 'extension-review';
  }
  // Default is 'today' (already set)
  
  renderHeader();
  await loadInitialData();
  await renderApp();
});

// Render header
function renderHeader() {
  destroyTutorNpsChart();
  if (typeof refreshExtensionReviewCapability === 'function') refreshExtensionReviewCapability();
  const app = document.getElementById('app');
  
  // Debug: Log current user info
  console.log('renderHeader - currentUser:', currentUser);
  console.log('renderHeader - currentUser.role:', currentUser?.role);
  
  // Build user management button (admin only)
  const userManagementButton = currentUser && currentUser.role === 'admin' ? `
    <button id="nav-roster-approvals" data-nav-page="roster-approvals" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'roster-approvals' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-clipboard-check mr-2"></i>変更承認
    </button>
    <button id="nav-users" data-nav-page="users" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'users' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-users-cog mr-2"></i>ユーザー管理
    </button>
  ` : '';
  
  // Build database management button (admin only)
  const databaseManagementButton = currentUser && currentUser.role === 'admin' ? `
    <button id="nav-database" data-nav-page="database" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'database' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-database mr-2"></i>DB管理
    </button>
  ` : '';

  // Build funnel management button (leader or above)
  const extensionReviewButton = currentUser && currentUser.role === 'admin' && typeof extensionReviewFeatureEnabled !== 'undefined' && extensionReviewFeatureEnabled ? `
    <button data-er-read-action="open-page" class="px-4 py-2 rounded-lg font-semibold bg-orange-600 text-white hover:bg-orange-700">延長審査AI採点</button>
  ` : '';
  const funnelManagementButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-funnel" data-nav-page="funnel" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'funnel' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-filter mr-2"></i>ファネル管理
    </button>
  ` : '';
  
  // Build VQ diagnosis button (leader or above)
  const vqDiagnosisButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-vq-diagnosis" data-nav-page="vq-diagnosis" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'vq-diagnosis' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-clipboard-check mr-2"></i>VQ診断
    </button>
  ` : '';
  
  // Build lesson reports button (leader or above)
  const lessonReportsButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-lesson-reports" data-nav-page="lesson-reports" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'lesson-reports' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-clipboard-list mr-2"></i>レッスン報告
    </button>
  ` : '';
  
  // Build roulette winners button (leader or above)
  const rouletteWinnersButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-roulette-winners" onclick="changePage('roulette-winners')" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'roulette-winners' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-trophy mr-2"></i>特典送付済み
    </button>
  ` : '';

  // Build minutes button (admin or leader)
  const minutesButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-minutes" data-nav-page="minutes" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'minutes' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-file-alt mr-2"></i>議事録
    </button>
  ` : '';

  // Build lesson contents button (leader or above)
  const lessonContentsButton = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <button id="nav-lesson-contents" data-nav-page="lesson-contents" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'lesson-contents' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
      <i class="fas fa-book-open mr-2"></i>レッスン内容管理
    </button>
  ` : '';
  
  console.log('renderHeader - userManagementButton:', userManagementButton ? 'yes' : 'no');
  console.log('renderHeader - databaseManagementButton:', databaseManagementButton ? 'yes' : 'no');
  
  app.innerHTML = `
    <div class="min-h-screen bg-gray-50">
      <!-- Header -->
      <header class="bg-gradient-to-r from-blue-600 to-indigo-700 text-white shadow-lg">
        <div class="container mx-auto px-4 py-6">
          <div class="flex justify-between items-start">
            <div>
              <h1 class="text-3xl font-bold">
                <i class="fas fa-users mr-3"></i>
                WannaV 中央管理システム
              </h1>
            </div>
            
            <!-- User info and logout -->
            <div class="flex items-center gap-4">
              ${currentUser.role === 'admin' || currentUser.role === 'leader' ? `
                <!-- Survey Notification Toggle (Leader+) -->
                <div class="flex items-center gap-2 px-3 py-2 bg-blue-700 rounded-lg">
                  <span class="text-sm text-white">特典通知:</span>
                  <button 
                    id="survey-notification-toggle" 
                    onclick="toggleSurveyNotification()" 
                    class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-white focus:ring-offset-2 focus:ring-offset-blue-600"
                  >
                    <span class="sr-only">特典通知の切り替え</span>
                    <span id="survey-toggle-indicator" class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform"></span>
                  </button>
                  <span id="survey-toggle-label" class="text-xs font-semibold text-white">OFF</span>
                </div>
              ` : ''}
              <div class="text-right">
                <div class="text-sm text-blue-100">ログイン中</div>
                <div class="font-semibold">${currentUser.tutorName || currentUser.email}</div>
                <div class="text-xs text-blue-200">${getRoleLabel(currentUser.role)}</div>
              </div>
              <button onclick="logout()" class="px-4 py-2 bg-blue-700 hover:bg-blue-800 rounded-lg transition">
                <i class="fas fa-sign-out-alt mr-2"></i>ログアウト
              </button>
            </div>
          </div>
          
          <!-- Navigation - Organized by sections -->
          <nav class="mt-6 flex gap-4 flex-wrap">
            <!-- Lesson Section (Green) -->
            <div class="flex gap-2">
              <button id="nav-today" data-nav-page="today" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'today' ? 'bg-white text-green-600' : 'bg-green-600 text-white hover:bg-green-700'}">
                <i class="fas fa-calendar-day mr-2"></i>今日のレッスン
              </button>
              <button id="nav-reservations" data-nav-page="reservations" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'reservations' ? 'bg-white text-green-600' : 'bg-green-600 text-white hover:bg-green-700'}">
                <i class="fas fa-calendar-check mr-2"></i>予約管理
              </button>
              <button id="nav-helpers" data-nav-page="helpers" class="relative px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'helpers' ? 'bg-white text-green-600' : 'bg-green-600 text-white hover:bg-green-700'}">
                <i class="fas fa-hands-helping mr-2"></i>助っ人待ち
                <span id="helper-badge" class="hidden absolute -top-1 -left-1 bg-red-600 text-white text-xs font-bold rounded-full h-5 w-5 flex items-center justify-center"></span>
              </button>
            </div>
            
            <!-- Divider -->
            <div class="w-px bg-white/30"></div>
            
            <!-- Student Section (Blue) -->
            <div class="flex gap-2">
              <button id="nav-students" data-nav-page="students" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'students' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-user-graduate mr-2"></i>生徒管理
              </button>
              <button id="nav-red-list" data-nav-page="red-list" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'red-list' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-exclamation-triangle mr-2"></i>アクションポイント
              </button>
              <button id="nav-extensions" data-nav-page="extensions" class="relative px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'extensions' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-sync-alt mr-2"></i>延長管理
                <span id="extension-hearing-badge" class="hidden absolute -top-1 -left-1 bg-orange-500 text-white text-xs font-bold rounded-full h-5 w-5 flex items-center justify-center"></span>
                <span id="extension-exam-badge" class="hidden absolute -top-1 left-8 bg-red-600 text-white text-xs font-bold rounded-full h-5 w-5 flex items-center justify-center"></span>
              </button>
              <button id="nav-suspensions" data-nav-page="suspensions" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'suspensions' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-pause-circle mr-2"></i>休会管理
              </button>
              <button id="nav-broadcast" data-nav-page="broadcast" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'broadcast' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-bullhorn mr-2"></i>一斉送信
              </button>
              ${currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
              <button id="nav-handover" data-nav-page="handover" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'handover' ? 'bg-white text-blue-600' : 'bg-blue-600 text-white hover:bg-blue-700'}">
                <i class="fas fa-exchange-alt mr-2"></i>引き継ぎ管理
              </button>
              ` : ''}
            </div>
            
            <!-- Divider -->
            <div class="w-px bg-white/30"></div>
            
            <!-- Tutor Section (Purple) -->
            <div class="flex gap-2">
              <button id="nav-tutors" data-nav-page="tutors" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'tutors' ? 'bg-white text-purple-600' : 'bg-purple-600 text-white hover:bg-purple-700'}">
                <i class="fas fa-chalkboard-teacher mr-2"></i>Tutor管理
              </button>
              <button id="nav-daily-reports" data-nav-page="daily-reports" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'daily-reports' ? 'bg-white text-purple-600' : 'bg-purple-600 text-white hover:bg-purple-700'}">
                <i class="fas fa-clipboard-list mr-2"></i>日報管理
              </button>
              ${currentUser && currentUser.role === 'admin' ? `
              <button id="nav-tutor-red-list" data-nav-page="tutor-red-list" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'tutor-red-list' ? 'bg-white text-purple-600' : 'bg-purple-600 text-white hover:bg-purple-700'}">
                <i class="fas fa-exclamation-triangle mr-2"></i>Tutorレッドリスト
              </button>
              ` : ''}
              <button id="nav-schedules" data-nav-page="schedules" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'schedules' ? 'bg-white text-purple-600' : 'bg-purple-600 text-white hover:bg-purple-700'}">
                <i class="fas fa-calendar-alt mr-2"></i>スケジュール
              </button>
            </div>
            
            ${userManagementButton || databaseManagementButton || funnelManagementButton || vqDiagnosisButton || lessonReportsButton || rouletteWinnersButton || minutesButton || lessonContentsButton || extensionReviewButton ? `
              <!-- Divider -->
              <div class="w-px bg-white/30"></div>
              
              <!-- Admin Section (Orange) -->
              <div class="flex gap-2">
                ${minutesButton}
                ${lessonContentsButton}
                ${vqDiagnosisButton}
                ${lessonReportsButton}
                ${lessonReportsButton ? `
                  <button data-nav-page="additional-lessons" class="px-4 py-2 rounded-lg font-semibold transition ${currentPage === 'additional-lessons' ? 'bg-white text-orange-600' : 'bg-orange-600 text-white hover:bg-orange-700'}">
                    <i class="fas fa-calendar-plus mr-2"></i>追加レッスン管理
                  </button>` : ''}
                ${rouletteWinnersButton}
                ${funnelManagementButton}
                <span id="extension-review-nav">${extensionReviewButton}</span>
                ${userManagementButton}
                ${databaseManagementButton}
              </div>
            ` : ''}
          </nav>
        </div>
      </header>

      <!-- Main Content -->
      <main class="container mx-auto px-4 py-8">
        <div id="loading" class="text-center py-12">
          <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
          <p class="mt-4 text-gray-600">データを読み込んでいます...</p>
        </div>
        <div id="content" class="hidden"></div>
      </main>
    </div>
  `;
  
  // Update toggle UI after header is rendered
  // Wait for next tick to ensure DOM is ready
  setTimeout(() => {
    updateSurveyToggleUI();
  }, 0);
}

/**
 * Get role label in Japanese
 */
function getRoleLabel(role) {
  switch(role) {
    case 'admin': return '管理者';
    case 'leader': return 'リーダー';
    case 'crew': return 'クルー';
    default: return role;
  }
}

// Load initial data
async function loadInitialData() {
  try {
    if (['admin', 'leader'].includes(currentUser?.role)) {
      // Sync data from Notion (Google API 一時障害時はスキップしてDBの既存データで続行)
      try {
        await axios.get(`${API_BASE}/api/students/sync`);
      } catch (syncError) {
        if (syncError.response && syncError.response.data) {
          const errorData = syncError.response.data;
          if (errorData.error && errorData.error.includes('Cache spreadsheet is empty')) {
            alert('⚠️ キャッシュシートが空です\n\nNotionからのデータ同期が必要です。\nキャッシュ更新スクリプトを実行してください。');
            throw syncError;
          }
        }
        const status = syncError.response ? syncError.response.status : 'network';
        console.warn(`⚠️ students/sync failed (HTTP ${status}) — continuing with existing DB data`);
      }

      try {
        const tutorSyncRes = await axios.get(`${API_BASE}/api/tutors/sync`);
        console.log('Tutor sync completed');
        if (tutorSyncRes.data && tutorSyncRes.data.deleted > 0) {
          console.log(`⚠️ ${tutorSyncRes.data.deleted}人のTutorがスプレッドシートから削除されたためDBからも削除されました`);
        }
      } catch (tutorSyncError) {
        const status = tutorSyncError.response ? tutorSyncError.response.status : 'network';
        console.warn(`⚠️ tutors/sync failed (HTTP ${status}) — continuing with existing DB data`);
      }

      // Sync lessons from Google Sheets (populated by GAS)
      try {
        console.log('Syncing lessons from Google Sheets...');
        const sheetSyncRes = await axios.get(`${API_BASE}/api/lessons/sync-from-sheet`);
        console.log('Sheet sync completed');
      } catch (lessonSyncError) {
        // Google API 一時障害時はスキップして続行（DBの既存データを使用）
        const status = lessonSyncError.response ? lessonSyncError.response.status : 'network';
        console.warn(`⚠️ lessons/sync-from-sheet failed (HTTP ${status}) — continuing with existing DB data`);
      }
    }

    // Load data
    const [studentsRes, tutorsRes] = await Promise.all([
      axios.get(`${API_BASE}/api/students`),
      axios.get(`${API_BASE}/api/tutors`)
    ]);

    students = studentsRes.data.data;
    tutors = tutorsRes.data.data;
    
    // Drop stale links when the student's profile becomes unavailable.
    cachedNotionUrls = Object.create(null);
    students.forEach(student => {
      if (student.notion_url) {
        cachedNotionUrls[student.student_id] = student.notion_url;
      }
    });
    
    console.log(`Cached ${Object.keys(cachedNotionUrls).length} Notion URLs`);
    
    // Load satisfaction data
    await loadSatisfactionData();

    // 選択月の回収率に使う集計データを取得する
    await loadSatisfactionLessonCompletion(selectedTutorYear, selectedTutorMonth, true);
    
    // Load monthly tutor stats (helper requests, accepted, reschedule counts)
    await loadTutorMonthlyStats();
    
    // Load weekly snapshot (前週スナップショット)
    await loadTutorWeeklySnapshot();
    
    // Load lesson stats and dates for current month
    await loadLessonStats();
    await loadLessonDates();
    
    // Load helper requests for badge count
    await loadHelperRequests();
    
    // Load extension tutor stats for badge count
    await loadExtensionTutorStats();
    
    // Load survey stats for all students
    await loadSurveyStats();
    
    // Load survey notification setting
    await loadSurveyNotificationSetting();
    
    // Set default filter to current tutor if available
    if (currentTutorName) {
      // Convert tutor_name to notion_name for filtering
      const notionName = getTutorNotionName(currentTutorName);
      if (notionName) {
        selectedTutor = notionName;          // Use Notion name for student filtering
        selectedLeader = currentTutorName;   // Use tutor_name for schedule leader filtering
        selectedAttendee = currentTutorName; // Use tutor_name for schedule attendee filtering
        console.log(`Default filter set - Tutor: ${currentTutorName}, Notion: ${notionName}`);
      } else {
        console.warn(`Could not find Notion name for tutor: ${currentTutorName}`);
      }
    }
  } catch (error) {
    console.error('Error loading initial data:', error);
    alert('データの読み込みに失敗しました: ' + error.message);
  }
}

const lessonMonthReadStates = new Map();
function beginLessonMonthRead(key) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role)) return null;
  const state = { token: sessionToken, id: currentUser.id, role: currentUser.role, page: currentPage, month: currentMonth.getTime(), root };
  lessonMonthReadStates.set(key, state);
  return () => lessonMonthReadStates.get(key) === state && sessionToken === state.token && currentUser?.id === state.id &&
    currentUser?.role === state.role && currentPage === state.page && currentMonth.getTime() === state.month && document.getElementById('content') === root;
}

// Load lesson statistics.
async function loadLessonStats() {
  const current = beginLessonMonthRead('stats');
  if (!current) return false;
  const year = currentMonth.getFullYear(), month = currentMonth.getMonth() + 1;
  try {
    const res = await axios.get(`${API_BASE}/api/lessons/stats/${year}/${month}`);
    if (!current()) return false;
    const next = Object.create(null);
    res.data.data.forEach(stat => { next[stat.student_id] = parseInt(stat.lesson_count); });
    lessonStats = next;
    return true;
  } catch {
    if (current()) console.error('Error loading lesson stats');
    return false;
  }
}

// Load satisfaction data
async function loadSatisfactionData() {
  try {
    const res = await axios.get(`${API_BASE}/api/tutors/satisfaction/all`);
    satisfactionData = res.data.data || {};
    npsByMonth = res.data.nps_by_month || {};
    if (res.data.cache_error) {
      satisfactionDataCacheError = true;
      console.warn('⚠️ Satisfaction data: Google API unavailable — empty data returned');
    } else {
      satisfactionDataCacheError = false;
      console.log('Loaded satisfaction data:', Object.keys(satisfactionData).length, 'tutors');
    }
  } catch (error) {
    console.error('Error loading satisfaction data:', error);
    satisfactionData = {};
    npsByMonth = {};
    satisfactionDataCacheError = false;
  }
}

function getTutorSatisfactionData(tutor, includeHistory = true) {
  if (!tutor) return {};
  const data = {
    ...(satisfactionData[tutor.tutor_name] || {}),
    ...(satisfactionData[tutor.employee_id] || {})
  };
  if (!includeHistory) return data;

  for (const [month, entry] of Object.entries(satisfactionLessonCompletionByMonth)) {
    const history = entry.history;
    if (history?.source === 'closed-month') {
      data[month] = Object.hasOwn(history.byTutor, tutor.employee_id)
        ? { ...data[month], ...history.byTutor[tutor.employee_id] }
        : undefined;
      continue;
    }
    if (history?.archivedByName && Object.hasOwn(history.archivedByName, tutor.tutor_name)) {
      const { satisfactionValue, ...metrics } = history.archivedByName[tutor.tutor_name];
      data[month] = {
        ...data[month], ...metrics,
        average: satisfactionValue === undefined ? data[month]?.average : satisfactionValue / 10
      };
    }
  }
  return data;
}

function getJstDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric'
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(values.year),
    month: Number(values.month),
    day: Number(values.day)
  };
}

function isLessonCompletionFilterActive(year, month, referenceDate = new Date()) {
  const current = getJstDateParts(referenceDate);
  const targetValue = Number(year) * 12 + Number(month);
  const currentValue = current.year * 12 + current.month;

  if (targetValue < currentValue) return true;
  if (targetValue > currentValue) return false;
  return current.day > 25;
}

function normalizeSatisfactionStudentId(studentId) {
  return String(studentId || '')
    .trim()
    .replace(/[\s　]/g, '')
    .replace(/－/g, '-')
    .toUpperCase();
}

function isRegularLessonStudent(student) {
  return student.status === 'アクティブ' &&
    !['永久会員', '在籍プラン', 'エントリープラン'].includes(student.contract_plan);
}

function getSatisfactionActiveStudents(tutor) {
  if (!tutor?.notion_name) return [];
  return students.filter(student =>
    student.homeroom_tutor === tutor.notion_name &&
    isRegularLessonStudent(student)
  );
}

function canViewOverallSatisfactionMetrics() {
  return currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader');
}

function isPastTutorMonth(year, month) {
  const current = getJstDateParts();
  return Number(year) * 12 + Number(month) < current.year * 12 + current.month;
}

function getHistoricalSatisfactionDenominator(tutor, year, month, metric) {
  const history = satisfactionLessonCompletionByMonth[`${year}/${month}`]?.history;
  if (history?.source === 'closed-month') {
    return Object.hasOwn(history.byTutor, tutor.employee_id) ? history.byTutor[tutor.employee_id][metric] : null;
  }
  if (history && Object.hasOwn(history.byTutor, tutor.notion_name)) {
    return history.byTutor[tutor.notion_name][metric];
  }
  if (history?.source === 'month-end' && (metric === 'overall' || history.lessonAvailable)) return 0;
  return null;
}

function getOverallSatisfactionDenominator(tutor, year, month) {
  if (isPastTutorMonth(year, month)) {
    return getHistoricalSatisfactionDenominator(tutor, year, month, 'overall');
  }
  return getSatisfactionActiveStudents(tutor).length;
}

const satisfactionCompletionReadStates = new Map();
let satisfactionCompletionCacheOwner = null;
async function loadSatisfactionLessonCompletion(year, month, force = false) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role)) return null;
  const token = sessionToken, id = currentUser.id, role = currentUser.role, page = currentPage;
  const selectedYear = selectedTutorYear, selectedMonth = selectedTutorMonth;
  if (!satisfactionCompletionCacheOwner || satisfactionCompletionCacheOwner.token !== token ||
      satisfactionCompletionCacheOwner.id !== id || satisfactionCompletionCacheOwner.role !== role) {
    satisfactionLessonCompletionByMonth = {};
    satisfactionCompletionCacheOwner = { token, id, role };
  }
  if (!isLessonCompletionFilterActive(year, month)) return null;
  const owner = satisfactionCompletionCacheOwner, key = `${year}/${month}`;
  const past = isPastTutorMonth(year, month);
  const cached = satisfactionLessonCompletionByMonth[key];
  if (!force && (past ? cached?.history : cached?.completedStudentIds)) return cached;
  const state = {};
  satisfactionCompletionReadStates.set(key, state);
  const current = () => satisfactionCompletionReadStates.get(key) === state && satisfactionCompletionCacheOwner === owner &&
    sessionToken === token && currentUser?.id === id && currentUser?.role === role && currentPage === page &&
    document.getElementById('content') === root && selectedTutorYear === selectedYear && selectedTutorMonth === selectedMonth;
  try {
    if (past) {
      const response = await axios.get(`${API_BASE}/api/tutors/satisfaction/denominators/${year}/${month}`);
      if (!current()) return null;
      satisfactionLessonCompletionByMonth[key] = { history: response.data.data };
      return satisfactionLessonCompletionByMonth[key];
    }
    const apiYearMonth = `${year}-${String(month).padStart(2, '0')}`;
    const response = await axios.get(`${API_BASE}/api/lesson-completion/completed-students`, { params: { yearMonth: apiYearMonth } });
    if (!current()) return null;
    const completedStudentIds = new Set((response.data.data?.completedStudentIds || []).map(normalizeSatisfactionStudentId));
    satisfactionLessonCompletionByMonth[key] = { loaded: true, completedStudentIds, checkedLessonCount: response.data.data?.checkedLessonCount || 0 };
    return satisfactionLessonCompletionByMonth[key];
  } catch {
    if (!current()) return null;
    console.error(past
      ? '[Tutor Satisfaction] Failed to load historical denominators'
      : '[Tutor Satisfaction] Failed to load lesson completion');
    if (past) {
      satisfactionLessonCompletionByMonth[key] = { historyError: true };
    } else {
      delete satisfactionLessonCompletionByMonth[key];
    }
    return null;
  }
}

function getSatisfactionDenominator(tutor, year, month) {
  if (isPastTutorMonth(year, month)) {
    return getHistoricalSatisfactionDenominator(tutor, year, month, 'lesson');
  }
  const activeStudents = getSatisfactionActiveStudents(tutor);
  const completionData = satisfactionLessonCompletionByMonth[`${year}/${month}`];

  // 当月の26日以降は、実施済みデータを取得できた場合に分母を絞る。
  if (isLessonCompletionFilterActive(year, month) && completionData?.loaded) {
    return activeStudents.filter(student =>
      completionData.completedStudentIds.has(normalizeSatisfactionStudentId(student.student_id))
    ).length;
  }

  return activeStudents.length;
}

// Load monthly tutor stats (helper requests, accepted, reschedule counts)
const tutorMonthReadStates = new Map();
function beginTutorMonthRead(key) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role)) return null;
  const state = { token: sessionToken, id: currentUser.id, role: currentUser.role, page: currentPage,
    year: selectedTutorYear, month: selectedTutorMonth, root };
  tutorMonthReadStates.set(key, state);
  return () => tutorMonthReadStates.get(key) === state && sessionToken === state.token && currentUser?.id === state.id &&
    currentUser?.role === state.role && currentPage === state.page && selectedTutorYear === state.year && selectedTutorMonth === state.month &&
    document.getElementById('content') === root;
}
async function loadTutorMonthlyStats() {
  const current = beginTutorMonthRead('monthly');
  if (!current) return false;
  try {
    const res = await axios.get(`${API_BASE}/api/tutors/monthly-stats/${selectedTutorYear}/${selectedTutorMonth}`);
    if (!current()) return false;
    if (res.data.success) tutorMonthlyStats = res.data.data || { byEmployeeId: {}, rescheduleByName: {} };
    return true;
  } catch {
    if (!current()) return false;
    console.error('Error loading tutor monthly stats');
    tutorMonthlyStats = { byEmployeeId: {}, rescheduleByName: {} };
    return true;
  }
}
async function loadTutorWeeklySnapshot() {
  const current = beginTutorMonthRead('weekly');
  if (!current) return false;
  try {
    const ym = `${selectedTutorYear}/${selectedTutorMonth}`;
    const res = await axios.get(`${API_BASE}/api/tutors/weekly-snapshot/latest?year_month=${encodeURIComponent(ym)}`);
    if (!current()) return false;
    tutorWeeklySnapshotData = res.data.success ? (res.data.data || {}) : {};
    return true;
  } catch {
    if (!current()) return false;
    console.error('Error loading tutor weekly snapshot');
    tutorWeeklySnapshotData = {};
    return true;
  }
}

// Load lesson dates for current month
async function loadLessonDates() {
  const current = beginLessonMonthRead('dates');
  if (!current) return false;
  const year = currentMonth.getFullYear(), month = currentMonth.getMonth() + 1;
  try {
    const res = await axios.get(`${API_BASE}/api/lessons/month/${year}/${month}`);
    if (!current()) return false;
    const next = Object.create(null);
    res.data.data.forEach(lesson => {
      if (!next[lesson.student_id]) next[lesson.student_id] = [];
      const utcDate = new Date(lesson.lesson_date);
      const [, monthStr, dayStr] = lesson.lesson_date.split('T')[0].split('-');
      // 初期表示と同じく、シートの時刻を優先し、未設定時はDBの時刻を時差変換せずに使う。
      const time = lesson.lesson_time || `${utcDate.getUTCHours()}:${String(utcDate.getUTCMinutes()).padStart(2, '0')}`;
      next[lesson.student_id].push({ date: utcDate, formatted: `${parseInt(monthStr)}/${parseInt(dayStr)}`, time, calendarEventId:lesson.calendar_event_id });
    });
    Object.keys(next).forEach(studentId => { next[studentId].sort((a, b) => a.date - b.date); });
    lessonDates = next;
    return true;
  } catch {
    if (current()) console.error('Error loading lesson dates');
    return false;
  }
}

// Load lesson dates for today (always loads current month)
async function loadTodayLessonDates() {
  try {
    const today = new Date();
    const year = today.getFullYear();
    const month = today.getMonth() + 1;
    
    const res = await axios.get(`${API_BASE}/api/lessons/month/${year}/${month}`);
    
    // キャッシュをリセットして今月データを入れ直す
    lessonDates = {};
    _loadedLessonMonths.clear();
    _mergeLessonDataIntoCache(res.data.data);
    _loadedLessonMonths.add(`${year}-${month}`);
    
    console.log(`Loaded ${Object.keys(lessonDates).length} students' lesson dates for today's page`);
  } catch (error) {
    console.error('Error loading today lesson dates:', error);
  }
}

// 指定した年月のレッスンデータを lessonDates キャッシュに追記する
// （既にロード済みの月はAPIを叩かない）
const _loadedLessonMonths = new Set();
async function _loadLessonMonthIfNeeded(year, month) {
  const key = `${year}-${month}`;
  if (_loadedLessonMonths.has(key)) return;
  try {
    const res = await axios.get(`${API_BASE}/api/lessons/month/${year}/${month}`);
    _mergeLessonDataIntoCache(res.data.data);
    _loadedLessonMonths.add(key);
    console.log(`Loaded lesson dates for ${year}/${month} (cross-month navigation)`);
  } catch (error) {
    console.error(`Error loading lesson dates for ${year}/${month}:`, error);
  }
}

// APIレスポンスのレッスン配列を lessonDates に追記するヘルパー
function _mergeLessonDataIntoCache(lessons) {
  lessons.forEach(lesson => {
    if (!lessonDates[lesson.student_id]) {
      lessonDates[lesson.student_id] = [];
    }
    
    // Parse UTC date from database
    const utcDate = new Date(lesson.lesson_date);
    
    // Format as JST date string
    // Note: Database stores JST times as UTC, so we need to extract the date part
    const dateStr = lesson.lesson_date.split('T')[0]; // "2026-02-26"
    const [yearStr, monthStr, dayStr] = dateStr.split('-');
    
    // Extract time from lesson_date (stored as JST in UTC format) or use lesson_time from sheet
    let timeStr;
    if (lesson.lesson_time) {
      // Use time from spreadsheet (J column)
      timeStr = lesson.lesson_time;
    } else {
      // Fallback: extract from lesson_date
      const timePart = lesson.lesson_date.split('T')[1]?.split('.')[0] || '00:00:00';
      const [hourStr, minuteStr] = timePart.split(':');
      const hour = parseInt(hourStr);
      const minute = parseInt(minuteStr);
      timeStr = `${hour}:${minute.toString().padStart(2, '0')}`;
    }
    
    // 重複追加を防ぐ（同じ lesson_date が既にキャッシュにあればスキップ）
    const alreadyExists = lessonDates[lesson.student_id].some(
      d => d.formatted === `${parseInt(monthStr)}/${parseInt(dayStr)}`
        && d.time === timeStr
    );
    if (!alreadyExists) {
      lessonDates[lesson.student_id].push({
        date: utcDate,
        formatted: `${parseInt(monthStr)}/${parseInt(dayStr)}`,
        time: timeStr,
        calendarEventId: lesson.calendar_event_id,
        meet_link: lesson.meet_link || null
      });
    }
  });
  
  // Sort dates for all students
  Object.keys(lessonDates).forEach(studentId => {
    lessonDates[studentId].sort((a, b) => a.date - b.date);
  });
}

// Count how many lessons this student has in current month
function countLessonsThisMonth(studentId, currentDate) {
  const student = students.find(s => s.student_id === studentId);
  if (!student || !student.lesson_dates) return 0;
  
  const currentYear = new Date(currentDate).getFullYear();
  const currentMonth = new Date(currentDate).getMonth();
  
  let count = 0;
  student.lesson_dates.forEach(dateStr => {
    const lessonDate = new Date(dateStr);
    if (lessonDate.getFullYear() === currentYear && 
        lessonDate.getMonth() === currentMonth &&
        lessonDate <= new Date(currentDate)) {
      count++;
    }
  });
  
  return count;
}

// Load lesson report status for a specific date
async function loadLessonReportStatus(date) {
  const requestId = ++lessonReportStatusLoadId;
  const token = sessionToken, userId = currentUser?.id;
  if (!token || !currentUser) { lessonReportStatus = {}; return; }
  const current = () => requestId === lessonReportStatusLoadId && token === sessionToken && currentUser?.id === userId;
  try {
    const url = `${API_BASE}/api/lesson-reports/by-date/${date}`;
    
    const response = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;

    if (response.data.success) {
      // Store reports by student_id-date key
      lessonReportStatus = {};
      response.data.data.forEach(report => {
        // Extract date part only (YYYY-MM-DD) from ISO timestamp
        const dateOnly = report.lesson_date.split('T')[0];
        const key = `${report.student_id}-${dateOnly}`;
        lessonReportStatus[key] = report;
      });
    }
  } catch (error) {
    if (!current()) return;
    console.error('❌ Error loading lesson report status:');
    
    // 404 or other errors - initialize empty status (all buttons will show as "未提出")
    lessonReportStatus = {};
    
    // If it's a 404, the table probably doesn't exist yet
    if (error.response?.status === 404) {
      console.warn('⚠️ レッスン報告テーブルがまだ作成されていない可能性があります');
      console.warn('⚠️ マイグレーションを実行してください: npm run db:migrate');
    }
  }
}

// Render main app
async function renderApp() {
  // Check if elements exist
  const loadingElement = document.getElementById('loading');
  const contentElement = document.getElementById('content');
  
  if (loadingElement) {
    loadingElement.classList.add('hidden');
  }
  if (contentElement) {
    contentElement.classList.remove('hidden');
  }
  
  // Render based on current page
  if (currentPage === 'reservations') {
    renderReservationsPage();
  } else if (currentPage === 'students') {
    renderStudentsPage();
  } else if (currentPage === 'red-list') {
    await renderRedListPage();
  } else if (currentPage === 'tutors') {
    renderTutorsPage();
  } else if (currentPage === 'today') {
    await renderTodayLessonsPage();
  } else if (currentPage === 'helpers') {
    await renderHelpersPage();
  } else if (currentPage === 'schedules') {
    await renderSchedulesPage();
  } else if (currentPage === 'roster-approvals' && currentUser?.role === 'admin') {
    await renderRosterApprovals();
  } else if (currentPage === 'users') {
    await renderUsersPage();
  } else if (currentPage === 'extensions') {
    await renderExtensionsPage();
  } else if (currentPage === 'suspensions') {
    await renderSuspensionsPage();
  } else if (currentPage === 'broadcast') {
    await renderBroadcastPage();
  } else if (currentPage === 'database') {
    await renderDatabasePage();
  } else if (currentPage === 'vq-diagnosis') {
    await renderVQDiagnosisPage();
  } else if (currentPage === 'additional-lessons') {
    await renderAdditionalLessons();
  } else if (currentPage === 'lesson-reports') {
    await renderLessonReportsPage();
  } else if (currentPage === 'roulette-winners') {
    await renderRouletteWinnersPage();
  } else if (currentPage === 'handover') {
    await renderHandoverPage();
  } else if (currentPage === 'tutor-red-list') {
    if (!currentUser || currentUser.role !== 'admin') {
      showNotification('このページは管理者のみアクセスできます', 'error');
      currentPage = 'today';
      await renderPage();
      return;
    }
    await renderTutorRedListPage();
  } else if (currentPage === 'daily-reports') {
    await renderDailyReportsPage();
  } else if (currentPage === 'minutes') {
    await renderMinutesPage();
  } else if (currentPage === 'lesson-contents') {
    if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
      currentPage = 'today';
      await renderTodayLessonsPage();
      return;
    }
    await renderLessonContentsPage();
  } else if (currentPage === 'extension-review') {
    if (!currentUser || currentUser.role !== 'admin') {
      currentPage = 'today';
      await renderTodayLessonsPage();
      return;
    }
    await renderExtensionReviewPage();
  } else if (currentPage === 'funnel') {
    if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
      showNotification('このページはリーダー以上のみアクセスできます', 'error');
      currentPage = 'today';
      await renderTodayLessonsPage();
      return;
    }
    await renderFunnelPage();
  } else {
    // Default to today's lessons
    currentPage = 'today';
    await renderTodayLessonsPage();
  }
}

// Change page
async function changePage(page) {
  if (page === 'funnel' && (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader'))) {
    showNotification('このページはリーダー以上のみアクセスできます', 'error');
    return;
  }
  currentPage = page;
  renderHeader();
  
  // Update all badges after header render
  updateHelperBadge();
  updateExtensionBadges();
  
  await renderApp();
}

async function renderFunnelPage() {
  const content = document.getElementById('content');
  content.innerHTML = `
    <div class="bg-white rounded-xl shadow-md p-10 text-center">
      <i class="fas fa-spinner fa-spin text-4xl text-orange-500"></i>
      <p class="mt-4 text-gray-600">ファネルデータを集計しています...</p>
    </div>
  `;

  const requestedYear = funnelSelectedYear;
  const requestedMonth = funnelSelectedMonth;
  try {
    const response = await axios.get(`${API_BASE}/api/funnel`, {
      params: { year: requestedYear, month: requestedMonth },
      headers: { Authorization: `Bearer ${sessionToken}` }
    });

    if (requestedYear !== funnelSelectedYear || requestedMonth !== funnelSelectedMonth) return;
    funnelData = response.data.data;
    funnelWarnings = response.data.warnings || [];

    renderFunnelDashboard();
  } catch (error) {
    console.error('[Funnel] Failed to load data:', error);
    const message = error.response?.data?.error || error.message;
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-xl p-8 text-center">
        <i class="fas fa-exclamation-circle text-4xl text-red-500"></i>
        <h2 class="mt-4 text-lg font-bold text-red-800">ファネルデータを取得できませんでした</h2>
        <p class="mt-2 text-sm text-red-700">${escapeHtml(message)}</p>
        <button data-funnel-action="reload" class="mt-5 px-5 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition">
          <i class="fas fa-redo mr-2"></i>再読み込み
        </button>
      </div>
    `;
  }
}

function renderFunnelMetric(metric) {
  if (!metric.available) return 'データ対象外';
  if (metric.denominator === 0 || metric.rate === null) return '対象者なし';
  return `${Number(metric.rate).toFixed(1)}%`;
}

function renderFunnelVisualization(title, metrics, accentClass) {
  const stages = [
    { key: 'payment', label: 'お支払い完了率', hint: '対象月の前月分の支払いが完了', icon: 'fa-credit-card', color: '#2563eb' },
    { key: 'reservation', label: 'レッスン予約率', hint: '支払い完了生徒数×月2回を分母に、予約1回ずつを集計', icon: 'fa-calendar-check', color: '#4f46e5', unit: '回' },
    { key: 'completion', label: 'レッスン実施率', hint: '予約回数を分母に、実施1回ずつを集計', icon: 'fa-chalkboard-teacher', color: '#7c3aed', unit: '回' },
    { key: 'survey', label: 'アンケート回答率', hint: '対象生徒のうち、対象月に1回以上回答', icon: 'fa-comment-dots', color: '#db2777' },
    { key: 'surveyAmongCompleted', label: '実施者アンケート回答率', hint: '対象月に1回以上レッスンを実施した生徒のうち、対象月に1回以上回答', icon: 'fa-clipboard-check', color: '#be185d' }
  ];

  const stageRows = stages.map((stage, index) => {
    const metric = metrics[stage.key];
    const rateText = renderFunnelMetric(metric);
    const countText = metric.available
      ? `${metric.numerator} / ${metric.denominator}${stage.unit || '名'}`
      : `— / ${metric.denominator}${stage.unit || '名'}`;
    const paymentCoverage = stage.key === 'payment' && metric.available && metric.knownCount < metric.denominator
      ? `<div class="mt-1 text-xs text-white/80">支払情報確認可能 ${metric.knownCount} / ${metric.denominator}名</div>`
      : '';

    return `
      ${index > 0 ? `
        <div class="hidden lg:flex items-center justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
        <div class="lg:hidden flex items-center justify-center text-gray-400 py-1"><i class="fas fa-arrow-down"></i></div>
      ` : ''}
      <div class="rounded-xl text-white px-5 py-5 text-center shadow-sm min-w-[190px]" style="background:${stage.color}" title="${escapeHtml(stage.hint)}">
        <div class="flex items-center justify-center gap-2 text-sm font-semibold text-white/90">
          <i class="fas ${stage.icon}"></i>${stage.label}
        </div>
        <div class="mt-2 text-3xl font-black tracking-tight">${rateText}</div>
        <div class="mt-1 text-sm text-white/90">${countText}</div>
        ${paymentCoverage}
      </div>
    `;
  }).join('');

  return `
    <section class="bg-white rounded-2xl shadow-md border border-gray-100 overflow-hidden">
      <div class="px-6 py-5 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-xl font-bold text-gray-900">${escapeHtml(title)}</h2>
          <p class="mt-1 text-sm text-gray-500">対象生徒 ${metrics.denominator}名</p>
        </div>
        <span class="px-3 py-1 rounded-full text-xs font-bold ${accentClass}">月次ファネル</span>
      </div>
      <div class="px-4 sm:px-6 py-7 overflow-x-auto">
        <div class="min-w-[240px] lg:min-w-[1280px] grid grid-cols-1 lg:grid-cols-[200px_32px_1fr_32px_1fr_32px_1fr_32px_1fr_32px_1fr] items-stretch" role="img" aria-label="${escapeHtml(title)}の月次ファネル">
          <div class="rounded-xl bg-slate-800 text-white py-5 px-5 text-center shadow-sm flex flex-col justify-center">
            <span class="font-bold">対象生徒</span>
            <span class="mt-1 text-3xl font-black">${metrics.denominator}名</span>
          </div>
          <div class="hidden lg:flex items-center justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
          <div class="lg:hidden flex items-center justify-center text-gray-400 py-1"><i class="fas fa-arrow-down"></i></div>
          ${stageRows}
        </div>
      </div>
    </section>
  `;
}

function renderFunnelRateCard(label, metric, options = {}) {
  const rate = metric?.denominator > 0 && metric?.rate !== null
    ? `${Number(metric.rate).toFixed(1)}%`
    : '対象者なし';
  const tone = options.primary
    ? 'border-red-300 bg-red-50 text-red-900'
    : 'border-gray-300 bg-white text-gray-900';
  return `
    <div class="rounded-xl border-2 ${tone} px-5 py-4 text-center shadow-sm min-w-[170px]">
      <div class="text-sm font-bold">${escapeHtml(label)}</div>
      <div class="mt-1 text-2xl font-black">${rate}</div>
      <div class="mt-1 text-xs text-gray-600">${Number(metric?.numerator || 0)} / ${Number(metric?.denominator || 0)}名</div>
    </div>
  `;
}

function renderAttritionFlow(attrition) {
  const monthCards = (attrition?.months || []).map(item =>
    renderFunnelRateCard(`${item.month}カ月目離脱率`, item, { primary: item.month === 1 })
  ).join('');

  return `
    <section class="bg-white rounded-2xl shadow-md border border-gray-100 overflow-hidden">
      <div class="px-6 py-5 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-xl font-bold text-gray-900">加入後1～5カ月の離脱分析</h2>
          <p class="mt-1 text-sm text-gray-500">加入から5カ月以上経過した生徒様を共通母集団とし、一人を1つの離脱月に割り当てます</p>
        </div>
        <span class="px-3 py-1 rounded-full text-xs font-bold bg-red-100 text-red-700">対象 ${Number(attrition?.cohortCount || 0)}名</span>
      </div>
      <div class="p-6 overflow-x-auto">
        <div class="min-w-[240px] lg:min-w-[1040px] grid grid-cols-1 lg:grid-cols-[220px_42px_1fr] items-center gap-y-3">
          ${renderFunnelRateCard('5カ月累積離脱率', attrition?.cumulativeFiveMonth || {}, { primary: true })}
          <div class="hidden lg:flex justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
          <div class="lg:hidden flex justify-center text-gray-400"><i class="fas fa-arrow-down"></i></div>
          <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">${monthCards}</div>
        </div>
        <div class="mt-5 rounded-xl border-2 border-red-300 bg-red-50 px-5 py-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div class="font-bold text-red-900">状態的離脱数</div>
          </div>
          <div class="text-3xl font-black text-red-800">${attrition?.statusAttritionCount === null || attrition?.statusAttritionCount === undefined ? '&nbsp;' : `${Number(attrition.statusAttritionCount)}名`}</div>
        </div>
      </div>
    </section>
  `;
}

function renderFunnelCountCard(label, count, options = {}) {
  const unavailable = count === null || count === undefined;
  const tone = options.primary
    ? 'border-red-300 bg-red-50'
    : unavailable
      ? 'border-gray-300 border-dashed bg-gray-50'
      : 'border-gray-300 bg-white';
  const clickable = !unavailable && options.detailKey;
  const tag = clickable ? 'button' : 'div';
  const clickAttributes = clickable
    ? `type="button" data-detail-key="${escapeHtml(options.detailKey)}" data-detail-label="${escapeHtml(label)}" data-funnel-action="details"`
    : '';
  return `
    <${tag} ${clickAttributes} class="rounded-xl border-2 ${tone} px-4 py-3 text-center shadow-sm min-w-[170px] w-full ${clickable ? 'cursor-pointer hover:shadow-md hover:-translate-y-0.5 transition focus:outline-none focus:ring-2 focus:ring-orange-400' : ''}">
      <div class="text-sm font-bold text-gray-900">${escapeHtml(label)}</div>
      <div class="mt-1 ${unavailable ? 'text-sm font-semibold text-gray-400' : 'text-2xl font-black text-red-800'}">
        ${unavailable ? 'データ未取得' : `${Number(count)}${options.unit || '件'}`}
      </div>
      ${clickable ? '<div class="mt-1 text-[11px] font-semibold text-gray-500"><i class="fas fa-users mr-1"></i>生徒一覧を表示</div>' : ''}
    </${tag}>
  `;
}

function renderUnavailableChildren(items) {
  const columnClass = items.length >= 3
    ? 'xl:grid-cols-3'
    : items.length === 2
      ? 'xl:grid-cols-2'
      : 'xl:grid-cols-1';
  return `<div class="grid grid-cols-1 ${columnClass} gap-2">${items.map(item =>
    renderFunnelCountCard(item.label, item.value, { unit: item.unit, detailKey: item.detailKey })
  ).join('')}</div>`;
}

function renderCancellationBranch(label, count, children, detailKey) {
  if (!children || children.length === 0) {
    return `<div class="max-w-[210px]">${renderFunnelCountCard(label, count, { primary: true, detailKey })}</div>`;
  }
  return `
    <div class="grid grid-cols-1 lg:grid-cols-[210px_34px_1fr] items-center gap-y-2">
      ${renderFunnelCountCard(label, count, { primary: true, detailKey })}
      <div class="hidden lg:flex justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
      <div class="lg:hidden flex justify-center text-gray-400"><i class="fas fa-arrow-down"></i></div>
      ${renderUnavailableChildren(children)}
    </div>
  `;
}

function renderNonAttendanceFlow(breakdown) {
  return `
    <section class="bg-white rounded-2xl shadow-md border border-gray-100 overflow-hidden">
      <div class="px-6 py-5 border-b border-gray-100">
        <h2 class="text-xl font-bold text-gray-900">レッスン未受講の内訳</h2>
        <p class="mt-1 text-sm text-gray-500">未受講総数は月2回想定の未実施枠、未予約数は当月の予約が0回の生徒人数です</p>
      </div>
      <div class="p-6 overflow-x-auto">
        <div class="min-w-[240px] lg:min-w-[1180px] grid grid-cols-1 lg:grid-cols-[220px_40px_1fr] items-center gap-y-3">
          ${renderFunnelCountCard('レッスン未受講総数', breakdown?.lessonNotAttendedTotal, { primary: true, detailKey: 'lessonNotAttendedTotal' })}
          <div class="hidden lg:flex justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
          <div class="lg:hidden flex justify-center text-gray-400"><i class="fas fa-arrow-down"></i></div>
          <div class="space-y-6">
            <div class="grid grid-cols-1 lg:grid-cols-[220px_40px_1fr] items-center gap-y-3">
              ${renderFunnelCountCard('予約済み未受講数', breakdown?.bookedNotAttended, { primary: true, detailKey: 'bookedNotAttended' })}
              <div class="hidden lg:flex justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
              <div class="lg:hidden flex justify-center text-gray-400"><i class="fas fa-arrow-down"></i></div>
              <div class="space-y-4">
                ${renderCancellationBranch('事前キャンセル', breakdown?.studentReschedule, [
                  { label: '再予約し受講', value: breakdown?.unavailable?.rebookedAndCompleted, detailKey: 'rebookedAndCompleted' },
                  { label: '再予約し再キャンセル', value: breakdown?.unavailable?.rebookedAndCancelled, detailKey: 'rebookedAndCancelled' },
                  { label: '再予約済み・結果未確定', value: breakdown?.unavailable?.rebookingPending, detailKey: 'rebookingPending' },
                  { label: '再予約なし', value: breakdown?.unavailable?.noRebooking, detailKey: 'noRebooking' }
                ], 'studentReschedule')}
                ${renderCancellationBranch('連絡なしキャンセル', breakdown?.noShow, [
                  { label: '後日連絡あり', value: breakdown?.unavailable?.contactedLater, detailKey: 'contactedLater' },
                  { label: '連絡なしでそのまま無断キャンセル', value: breakdown?.unavailable?.noContactAfterNoShow, detailKey: 'noContactAfterNoShow' },
                  { label: '7日間確認中', value: breakdown?.unavailable?.followupPending, detailKey: 'followupPending' },
                  { label: 'Tutorからのリマインド', value: breakdown?.unavailable?.tutorReminderSent, detailKey: 'tutorReminderSent' }
                ], 'noShow')}
                ${renderCancellationBranch('先生都合キャンセル', breakdown?.tutorReschedule, [], 'tutorReschedule')}
              </div>
            </div>
            <div class="grid grid-cols-1 lg:grid-cols-[220px_40px_1fr] items-center gap-y-3">
              ${renderFunnelCountCard('未予約数', breakdown?.unreservedCount, { primary: true, unit: '名', detailKey: 'unreservedCount' })}
              <div class="hidden lg:flex justify-center text-gray-400"><i class="fas fa-arrow-right"></i></div>
              <div class="lg:hidden flex justify-center text-gray-400"><i class="fas fa-arrow-down"></i></div>
              ${renderUnavailableChildren([
                { label: '予約リンク未送付', value: breakdown?.unavailable?.bookingLinkNotSent, unit: '名', detailKey: 'bookingLinkNotSent' },
                { label: '予約リンク送付', value: breakdown?.unavailable?.bookingLinkSent, unit: '名', detailKey: 'bookingLinkSent' }
              ])}
            </div>
          </div>
        </div>
        <div class="mt-5 grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div class="rounded-lg bg-green-50 border border-green-200 px-4 py-3 text-green-800">
            <span class="font-bold">実施済み:</span> ${Number(breakdown?.completed || 0)}件
          </div>
          <div class="rounded-lg bg-gray-50 border border-gray-200 px-4 py-3 text-gray-600">
            後日連絡は無断キャンセル後7日間（翌月を含む）の生徒本人によるテキスト投稿を集計します。Tutorリマインドは同期間の生徒・Bot以外の投稿です。
            ${breakdown?.unavailable?.discordErrorCount > 0 ? `<div class="mt-1 text-amber-700">Discord判定不能: ${Number(breakdown.unavailable.discordErrorCount)}件</div>` : ''}
          </div>
        </div>
      </div>
    </section>
  `;
}

function showFunnelStudentDetails(detailKey, label) {
  const rows = funnelData?.cancellationBreakdown?.details?.[detailKey] || [];
  const modal = document.createElement('div');
  modal.id = 'funnel-student-details-modal';
  modal.className = 'fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4';
  modal.innerHTML = `
    <div class="bg-white rounded-2xl shadow-xl w-full max-w-5xl max-h-[85vh] flex flex-col overflow-hidden">
      <div class="px-6 py-4 border-b flex items-center justify-between gap-3">
        <div>
          <h2 class="text-xl font-bold text-gray-900">${escapeHtml(label)}・該当生徒様一覧</h2>
          <p class="mt-1 text-sm text-gray-500">${rows.length}名（同一生徒の複数件は「該当件数」にまとめています）</p>
        </div>
        <button type="button" data-funnel-action="close-details" class="w-9 h-9 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-600" aria-label="閉じる">
          <i class="fas fa-times"></i>
        </button>
      </div>
      <div class="overflow-auto">
        <table class="w-full min-w-[760px] text-sm">
          <thead class="sticky top-0 bg-gray-50 border-b text-gray-600">
            <tr>
              <th class="px-5 py-3 text-left">学籍番号</th>
              <th class="px-5 py-3 text-left">生徒名</th>
              <th class="px-5 py-3 text-left">担当Tutor</th>
              <th class="px-5 py-3 text-center">該当件数</th>
              <th class="px-5 py-3 text-left">状況</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(row => `
              <tr class="border-b border-gray-100 hover:bg-orange-50/40">
                <td class="px-5 py-3 font-mono">${escapeHtml(row.studentId)}</td>
                <td class="px-5 py-3 font-semibold text-gray-900">${escapeHtml(row.name || '-')}</td>
                <td class="px-5 py-3">${escapeHtml(getTutorDisplayName(row.homeroomTutor) || row.homeroomTutor || '-')}</td>
                <td class="px-5 py-3 text-center font-bold">${Number(row.count || 0)}</td>
                <td class="px-5 py-3 text-gray-600">${escapeHtml(row.status || '-')}</td>
              </tr>
            `).join('') || `
              <tr><td colspan="5" class="px-5 py-12 text-center text-gray-500">該当する生徒様はいません</td></tr>
            `}
          </tbody>
        </table>
      </div>
    </div>`;
  modal.addEventListener('click', event => {
    if (event.target === modal) closeFunnelStudentDetails();
  });
  document.body.appendChild(modal);
}

function closeFunnelStudentDetails() {
  document.getElementById('funnel-student-details-modal')?.remove();
}

function renderFunnelTableMetric(metric, unit = '名', showCoverage = false) {
  if (!metric.available) {
    return '<span class="inline-flex px-2.5 py-1 rounded-full bg-gray-100 text-gray-500 text-xs font-semibold">データ対象外</span>';
  }
  if (metric.denominator === 0 || metric.rate === null) {
    return '<span class="text-gray-400">-</span>';
  }

  const coverage = showCoverage && metric.knownCount < metric.denominator
    ? `<div class="mt-1 text-xs text-amber-600">確認可能 ${metric.knownCount}/${metric.denominator}名</div>`
    : '';
  return `
    <div class="font-bold text-gray-900">${Number(metric.rate).toFixed(1)}%</div>
    <div class="mt-0.5 text-xs text-gray-500">${metric.numerator}/${metric.denominator}${unit}</div>
    ${coverage}
  `;
}

function renderTutorFunnelTable(tutors) {
  const rows = (tutors || []).map(tutor => {
    const metrics = tutor.metrics;
    return `
      <tr class="border-b border-gray-100 hover:bg-purple-50/40 transition">
        <td class="px-5 py-4 whitespace-nowrap font-semibold text-gray-900">${escapeHtml(tutor.name)}</td>
        <td class="px-5 py-4 text-center text-gray-700 font-semibold">${metrics.denominator}名</td>
        <td class="px-5 py-4 text-center">${renderFunnelTableMetric(metrics.payment, '名', true)}</td>
        <td class="px-5 py-4 text-center">${renderFunnelTableMetric(metrics.reservation, '回')}</td>
        <td class="px-5 py-4 text-center">${renderFunnelTableMetric(metrics.completion, '回')}</td>
        <td class="px-5 py-4 text-center">${renderFunnelTableMetric(metrics.survey)}</td>
        <td class="px-5 py-4 text-center">${renderFunnelTableMetric(metrics.surveyAmongCompleted)}</td>
      </tr>
    `;
  }).join('');

  return `
    <section class="bg-white rounded-2xl shadow-md border border-gray-100 overflow-hidden">
      <div class="px-6 py-5 border-b border-gray-100">
        <h2 class="text-xl font-bold text-gray-900">担当Tutor別</h2>
        <p class="mt-1 text-sm text-gray-500">全Tutorの月次結果を一覧で比較できます</p>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full min-w-[1080px]">
          <thead class="bg-gray-50 text-xs font-bold text-gray-600 uppercase tracking-wide">
            <tr>
              <th class="px-5 py-3 text-left">担当Tutor</th>
              <th class="px-5 py-3 text-center">対象生徒</th>
              <th class="px-5 py-3 text-center">お支払い完了率</th>
              <th class="px-5 py-3 text-center">レッスン予約率</th>
              <th class="px-5 py-3 text-center">レッスン実施率</th>
              <th class="px-5 py-3 text-center">アンケート回答率</th>
              <th class="px-5 py-3 text-center">実施者アンケート回答率</th>
            </tr>
          </thead>
          <tbody>
            ${rows || `
              <tr>
                <td colspan="7" class="px-5 py-10 text-center text-gray-500">表示対象のTutorがいません</td>
              </tr>
            `}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderFunnelDashboard() {
  if (!funnelData) return;

  const content = document.getElementById('content');
  const monthValue = `${funnelSelectedYear}-${String(funnelSelectedMonth).padStart(2, '0')}`;
  const warnings = funnelWarnings.length > 0 ? `
    <div class="mb-6 bg-amber-50 border border-amber-200 rounded-xl px-5 py-4 text-sm text-amber-800">
      <i class="fas fa-exclamation-triangle mr-2"></i>${funnelWarnings.map(escapeHtml).join('<br>')}
    </div>
  ` : '';
  const [paymentYear, paymentMonth] = String(funnelData.paymentReferenceYearMonth || '').split('-');
  const paymentNotice = !funnelData.paymentMonthAvailable ? `
    <div class="mb-6 bg-blue-50 border border-blue-200 rounded-xl px-5 py-4 text-sm text-blue-800">
      <i class="fas fa-info-circle mr-2"></i>
      ${funnelSelectedYear}年${funnelSelectedMonth}月に対応する${paymentYear}年${Number(paymentMonth)}月分の支払情報は現在のキャッシュにありません。支払情報は前月・当月分のみ保持されるため、この指標だけ「データ対象外」としています。
    </div>
  ` : '';

  content.innerHTML = `
    <div class="mb-7 flex flex-col lg:flex-row lg:items-end lg:justify-between gap-5">
      <div>
        <div class="flex items-center gap-3">
          <span class="w-11 h-11 rounded-xl bg-orange-100 text-orange-600 flex items-center justify-center">
            <i class="fas fa-filter text-xl"></i>
          </span>
          <div>
            <h1 class="text-2xl font-bold text-gray-900">ファネル管理</h1>
            <p class="text-sm text-gray-500">月次到達率・加入後離脱・未受講内訳を確認できます</p>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-xl shadow-sm border border-gray-200 p-4">
        <div class="flex flex-wrap items-end gap-3">
          <div>
          <label for="funnel-month" class="block text-xs font-bold text-gray-600 mb-1">対象月</label>
          <div class="flex items-center gap-2">
            <button data-funnel-action="previous-month" class="w-9 h-9 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700" aria-label="前月">
              <i class="fas fa-chevron-left"></i>
            </button>
            <input id="funnel-month" type="month" value="${monthValue}" data-funnel-month
                   class="h-9 px-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent">
            <button data-funnel-action="next-month" class="w-9 h-9 rounded-lg bg-gray-100 hover:bg-gray-200 text-gray-700" aria-label="翌月">
              <i class="fas fa-chevron-right"></i>
            </button>
          </div>
          </div>
          <button id="funnel-discord-refresh-button" onclick="refreshFunnelDiscordInsights()"
                  class="h-9 px-4 bg-indigo-600 text-white text-sm font-semibold rounded-lg hover:bg-indigo-700 transition">
            <i class="fab fa-discord mr-2"></i>Discord状況を更新
          </button>
        </div>
      </div>
    </div>

    ${warnings}
    ${paymentNotice}
    ${funnelData.discordScan ? `
      <div class="mb-6 bg-indigo-50 border border-indigo-200 rounded-xl px-5 py-3 text-sm text-indigo-800">
        <i class="fab fa-discord mr-2"></i>Discord状況 最終更新：${escapeHtml(formatDateTime(funnelData.discordScan.completed_at))}
        （${Number(funnelData.discordScan.processed_count || 0)}名処理、判定不能 ${Number(funnelData.discordScan.error_count || 0)}名）
      </div>
    ` : `
      <div class="mb-6 bg-amber-50 border border-amber-200 rounded-xl px-5 py-3 text-sm text-amber-800">
        <i class="fas fa-info-circle mr-2"></i>この月のDiscord状況はまだ取得されていません。「Discord状況を更新」を実行してください。
      </div>
    `}

    <div class="mb-6 bg-gray-50 border border-gray-200 rounded-xl px-5 py-4 text-sm text-gray-600">
      <div class="font-semibold text-gray-800 mb-1"><i class="fas fa-calculator mr-2 text-orange-500"></i>集計条件</div>
      <p>月次ファネルと未受講内訳は、対象月末までにレッスンを開始したアクティブ生徒様を対象とし、永久会員・在籍プラン・エントリープランは除外しています。支払い完了率は予約管理画面と同じく対象月の前月分を参照します。生徒様全体の予約率は「支払い完了人数 × 月2回」、実施率は「予約回数」をそれぞれ分母とします。担当Tutor別の表は従来どおり対象生徒数 × 月2回を分母にしています。</p>
      <p class="mt-2">離脱分析は契約プランの除外条件のみ共通とし、現在の在籍ステータスにかかわらず、加入から5カ月以上経過した生徒様を共通の分母にします。開始月から対象月までの実施済みレッスンを参照し、最後に受講した月の翌月を1～5カ月目のいずれか1つの離脱月として集計します。各月の離脱人数の合計は5カ月累積離脱人数と一致します。</p>
    </div>

    <div class="space-y-7">
      ${renderFunnelVisualization('生徒様全体', funnelData.overall, 'bg-orange-100 text-orange-700')}
      ${renderAttritionFlow(funnelData.attrition)}
      ${renderNonAttendanceFlow(funnelData.cancellationBreakdown)}
      ${renderTutorFunnelTable(funnelData.tutors)}
    </div>
  `;
}

async function changeFunnelMonth(delta) {
  const zeroBasedMonth = funnelSelectedYear * 12 + funnelSelectedMonth - 1 + delta;
  funnelSelectedYear = Math.floor(zeroBasedMonth / 12);
  funnelSelectedMonth = (zeroBasedMonth % 12) + 1;
  funnelData = null;
  await renderFunnelPage();
}

async function setFunnelMonth(value) {
  const match = String(value || '').match(/^(\d{4})-(\d{2})$/);
  if (!match) return;
  funnelSelectedYear = Number(match[1]);
  funnelSelectedMonth = Number(match[2]);
  funnelData = null;
  await renderFunnelPage();
}

async function refreshFunnelDiscordInsights() {
  const targetYear = funnelSelectedYear;
  const targetMonth = funnelSelectedMonth;
  const button = document.getElementById('funnel-discord-refresh-button');
  if (button) {
    button.disabled = true;
    button.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>更新を開始中...';
  }

  try {
    const response = await axios.post(
      `${API_BASE}/api/funnel/discord-scan`,
      { year: targetYear, month: targetMonth },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    const jobId = response.data.data.id;
    for (let attempt = 0; attempt < 450; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      const statusResponse = await axios.get(
        `${API_BASE}/api/funnel/discord-scan/${encodeURIComponent(jobId)}`,
        { headers: { 'Authorization': `Bearer ${sessionToken}` } }
      );
      const job = statusResponse.data.data;
      if (button) {
        button.innerHTML = `<i class="fas fa-spinner fa-spin mr-2"></i>${Number(job.processed_count || 0)}/${Number(job.total_count || 0)}名`;
      }
      if (job.status === 'completed') {
        showNotification(`Discord状況を更新しました（判定不能 ${Number(job.error_count || 0)}名）`, 'success');
        if (targetYear === funnelSelectedYear && targetMonth === funnelSelectedMonth) {
          funnelData = null;
          await renderFunnelPage();
        }
        return;
      }
      if (job.status === 'failed') throw new Error(job.error_message || 'Discord状況の更新に失敗しました');
    }
    throw new Error('Discord状況の更新がタイムアウトしました。処理はバックグラウンドで継続している可能性があります');
  } catch (error) {
    console.error('Discord状況更新エラー:', error);
    showNotification(error.response?.data?.error || error.message || 'Discord状況の更新に失敗しました', 'error');
    if (button) {
      button.disabled = false;
      button.innerHTML = '<i class="fab fa-discord mr-2"></i>Discord状況を更新';
    }
  }
}

// Render Reservations Page (original page with all columns)
function renderReservationsPage() {
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  
  const content = document.getElementById('content');
  
  content.innerHTML = `
    <!-- Controls -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
        <!-- Month Navigation -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-calendar-alt mr-2"></i>
            月選択
          </label>
          <div class="flex items-center gap-2">
            <button data-student-view-action="previous-month" class="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
              <i class="fas fa-chevron-left mr-2"></i>先月
            </button>
            <span class="px-4 py-2 bg-gray-100 rounded-lg font-semibold text-center flex-1" id="current-month-display">
              ${formatMonth(currentMonth)}
            </span>
            <button data-student-view-action="next-month" class="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
              来月<i class="fas fa-chevron-right ml-2"></i>
            </button>
          </div>
        </div>

        <!-- Tutor Filter -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-filter mr-2"></i>
            担当Tutor絞り込み
          </label>
          <select id="tutor-filter-reservations" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
            <option value="all" ${selectedTutor === 'all' ? 'selected' : ''}>すべてのTutor</option>
            ${getTutorOptions()}
          </select>
        </div>

        <!-- Reservation Count Filter -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-calendar-check mr-2"></i>
            予約回数絞り込み
          </label>
          <select id="reservation-count-filter" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
            <option value="all">すべて</option>
            <option value="above2">2回以上</option>
            <option value="below2">2回未満</option>
          </select>
        </div>
      </div>

      <!-- Actions -->
      <div class="mt-4 flex gap-2 flex-wrap">
        <button onclick="refreshData()" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
          <i class="fas fa-sync-alt mr-2"></i>データ更新
        </button>
        <button onclick="resetTestRouletteResults()" class="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition">
          <i class="fas fa-undo mr-2"></i>テスト抽選リセット
        </button>
        <button onclick="sendReminders()" class="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition">
          <i class="fas fa-bell mr-2"></i>リマインド送信
        </button>
        <button data-helper-prepare-action="open" class="px-4 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 transition">
          <i class="fas fa-hand-paper mr-2"></i>助っ人Tutor依頼
        </button>
      </div>

      <!-- 生徒検索 -->
      <div class="mt-3 flex gap-2 items-center">
        <div class="relative flex-1 max-w-sm">
          <i class="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm"></i>
          <input id="student-search-reservations" type="text"
                 placeholder="生徒名・学籍番号で検索..."
                 value="${escapeHtml(studentSearchQuery).replace(/"/g, '&quot;')}"
                 data-student-search-view="reservations"
                 class="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent">
        </div>
        ${studentSearchQuery ? `
        <button data-student-view-action="clear-search" data-student-search-view="reservations"
                class="px-3 py-2 text-sm bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 flex items-center gap-1">
          <i class="fas fa-times"></i>クリア
        </button>` : ''}
      </div>
    </div>

    <!-- Statistics (only Active students with レッスン中 or PROプラン) -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chart-bar mr-2"></i>
        統計情報 <span class="text-sm text-gray-500">(アクティブ・レッスン中/PROプランのみ)</span>
      </h2>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${renderStatistics()}
      </div>
    </div>

    <!-- Status Tabs -->
    <div class="bg-white rounded-lg shadow-md p-2 mb-6">
      <div class="flex flex-wrap gap-2">
        <button data-student-view-action="status-tab" data-student-status="active" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'active' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-check-circle mr-2"></i>アクティブ
        </button>
        <button data-student-view-action="status-tab" data-student-status="preparing" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'preparing' ? 'bg-orange-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-clock mr-2"></i>レッスン準備中
        </button>
        <button data-student-view-action="status-tab" data-student-status="suspended" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'suspended' ? 'bg-yellow-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-pause-circle mr-2"></i>休会
        </button>
        <button data-student-view-action="status-tab" data-student-status="graduated" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'graduated' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-user-graduate mr-2"></i>正規退会
        </button>
        <button data-student-view-action="status-tab" data-student-status="cancelled" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'cancelled' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-user-times mr-2"></i>無断キャンセル
        </button>
      </div>
      ${renderActiveSubTabs()}
    </div>

    <!-- Student List -->
    <div class="bg-white rounded-lg shadow-md p-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-list mr-2"></i>
        ${getTabTitle()}
      </h2>
      ${renderContractPlanTabs()}
      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">学籍番号</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">生徒名</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">ステータス</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">契約プラン</th>
              <th class="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider" style="max-width: 100px;">キャラ名</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">テキスト種別</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">担任Tutor</th>
              <th class="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン進捗</th>
              <th class="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">お支払い</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">今月の予約</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン日</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン実施</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">リンク</th>
            </tr>
          </thead>
          <tbody id="student-table-body" class="bg-white divide-y divide-gray-200">
            ${renderStudentRows()}
          </tbody>
        </table>
      </div>
    </div>
  `;
  
  // Set tutor filter and add event listener
  const tutorSelect = document.getElementById('tutor-filter-reservations');
  if (tutorSelect) {
    tutorSelect.value = selectedTutor;
    tutorSelect.addEventListener('change', async (e) => {
      await filterByTutor(e.target.value);
    });
  }
  
  // Set reservation count filter and add event listener
  const reservationCountSelect = document.getElementById('reservation-count-filter');
  if (reservationCountSelect) {
    reservationCountSelect.value = reservationCountFilter;
    reservationCountSelect.addEventListener('change', (e) => {
      reservationCountFilter = e.target.value;
      renderReservationsPage();
    });
  }
  
  // Load roulette markers for filtered students
  const filteredStudents = getFilteredStudents();
  filteredStudents.forEach(async (student) => {
    try {
      const stats = await loadStudentSurveyStats(student.student_id);
      updateRouletteMarker(student.student_id, stats);
    } catch (error) {
      console.error(`Failed to load roulette marker for ${student.student_id}:`, error);
    }
  });
  
  // Load lesson completion status for all students
  loadLessonCompletionBatch();
}

// Get tutor options for filter (only cached tutors)
function getTutorOptions() {
  const assignableNotionNames = new Set(
    tutors
      .filter(tutor => tutor.is_assignable === true)
      .map(tutor => tutor.notion_name)
      .filter(Boolean)
  );

  // ユーザー管理に登録済みで、契約解除ではないTutorのみを候補にする
  const uniqueNotionNames = [...new Set(
    students
      .map(s => s.homeroom_tutor)
      .filter(notionName => notionName && assignableNotionNames.has(notionName))
  )];
  
  // Map notion_name to tutor_name for display
  return uniqueNotionNames
    .map(notionName => ({ notionName, displayName: String(getTutorDisplayName(notionName)) }))
    .sort((a, b) => a.displayName.localeCompare(b.displayName, 'ja'))
    .map(({ notionName, displayName }) => {
      const isSelected = notionName === selectedTutor ? 'selected' : '';
      return `<option value="${studentDisplayAttribute(notionName)}" ${isSelected}>${studentDisplayText(displayName)}</option>`;
    })
    .join('');
}

// Render statistics (exclude 正規退会, 無断キャンセル, and 永久会員)
function renderStatistics() {
  const activeStudents = students.filter(isRegularLessonStudent);
  
  const filteredStudents = selectedTutor === 'all' 
    ? activeStudents
    : activeStudents.filter(s => s.homeroom_tutor === selectedTutor);
  
  const totalStudents = filteredStudents.length;
  
  const lessonCounts = filteredStudents.map(s => lessonStats[s.student_id] || 0);
  const zeroLessons = lessonCounts.filter(c => c === 0).length;
  const oneLessons = lessonCounts.filter(c => c === 1).length;
  const twoLessons = lessonCounts.filter(c => c === 2).length;
  const threePlusLessons = lessonCounts.filter(c => c >= 3).length;
  
  return `
    <div class="text-center">
      <div class="text-3xl font-bold text-blue-600">${totalStudents}</div>
      <div class="text-sm text-gray-600 mt-1">総生徒数</div>
    </div>
    <div class="text-center">
      <div class="text-3xl font-bold text-red-600">${zeroLessons}</div>
      <div class="text-sm text-gray-600 mt-1">予約0回</div>
    </div>
    <div class="text-center">
      <div class="text-3xl font-bold text-yellow-600">${oneLessons}</div>
      <div class="text-sm text-gray-600 mt-1">予約1回</div>
    </div>
    <div class="text-center">
      <div class="text-3xl font-bold text-cyan-600">${threePlusLessons}</div>
      <div class="text-sm text-gray-600 mt-1">予約3回以上</div>
    </div>
  `;
}

// Render student rows
function studentDisplayText(value) {
  return escapeHtml(String(value ?? ''));
}
function studentDisplayAttribute(value) {
  return studentDisplayText(value).replace(/"/g, '&quot;');
}
function studentDisplayLink(value) {
  try {
    const url = new URL(String(value ?? ''));
    return ['http:', 'https:'].includes(url.protocol) ? studentDisplayAttribute(url.href) : null;
  } catch { return null; }
}

function renderStudentRows() {
  const filteredStudents = getFilteredStudents();
  
  if (filteredStudents.length === 0) {
    return `
      <tr>
        <td colspan="13" class="px-6 py-4 text-center text-gray-500">
          該当する生徒が見つかりません
        </td>
      </tr>
    `;
  }
  
  return filteredStudents.map(student => {
    const lessonCount = lessonStats[student.student_id] || 0;
    const colorClass = getLessonCountColor(lessonCount);
    const dates = lessonDates[student.student_id] || [];
    const datesStr = dates.length > 0 
      ? dates.map(d => `${d.formatted} ${d.time || ''}`).join(', ')
      : '-';
    
    // Use pre-fetched Notion URL from cache (or generate from page ID as fallback)
    const notionUrl = studentDisplayLink(student.notion_url ||
      (!student.customer_link_mode && student.notion_page_id ? `https://www.notion.so/${student.notion_page_id.replace(/-/g, '')}` : null));
    
    // Discord URL from Discord destination spreadsheet
    const discordUrl = studentDisplayLink(student.discord_url);
    const youtubeUrl = studentDisplayLink(formatYouTubeUrl(student.youtube_channel_id));
    const xUrl = studentDisplayLink(formatXUrl(student.x_account_id));
    
    // Payment status with color coding
    // Show payment status for the month BEFORE the displayed month
    const viewYear = currentMonth.getFullYear();
    const viewMonth = currentMonth.getMonth() + 1; // JS months are 0-indexed
    
    // Get current real date
    const now = new Date();
    const realYear = now.getFullYear();
    const realMonth = now.getMonth() + 1;
    
    // Parse stored year month info
    let lastYearMonth = student.payment_year_month_last || '';
    let currentYearMonth = student.payment_year_month_current || '';
    
    let paymentStatus = '未払い';
    
    // If viewing current month, show last month's payment
    if (viewYear === realYear && viewMonth === realMonth) {
      paymentStatus = student.payment_status_last_month || '未払い';
    }
    // If viewing next month, show current month's payment
    else if (viewYear === realYear && viewMonth === realMonth + 1) {
      paymentStatus = student.payment_status_current_month || '未払い';
    }
    // For other months, default to last month
    else {
      paymentStatus = student.payment_status_last_month || '未払い';
    }
    
    // Determine payment status color
    let paymentColorClass = '';
    if (paymentStatus === '支払い完了' || paymentStatus === '支払完了') {
      paymentColorClass = 'text-green-600';
    } else if (paymentStatus === '未払い（連絡なし）' || paymentStatus === '未払い') {
      paymentColorClass = 'text-red-600 font-bold';
    } else if (paymentStatus === '未払い（遅れ）') {
      paymentColorClass = 'text-red-600';
    } else {
      paymentColorClass = 'text-gray-900'; // Default color (same as student name)
    }
    
    return `
      <tr class="hover:bg-gray-50 ${colorClass}">
        <td class="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">${studentDisplayText(student.student_id || '-')}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">
          <div class="flex items-center gap-2">
            <span>${studentDisplayText(student.name || '-')}</span>
            <span class="roulette-marker-loading" data-student-id="${studentDisplayAttribute(student.student_id)}"></span>
          </div>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${studentDisplayText(student.status || '-')}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${studentDisplayText(student.contract_plan || '-')}</td>
        <td class="px-3 py-3 text-sm text-gray-600" style="max-width: 100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${studentDisplayAttribute(student.character_name || '-')}">${studentDisplayText(student.character_name || '-')}</td>
        <td class="px-3 py-3 whitespace-nowrap text-center">${renderStudentTextTypeBadge(student.text_type)}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${studentDisplayText(getTutorDisplayName(student.homeroom_tutor))}</td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center font-semibold ${getLessonProgressClass(student.lesson_progress)}">${studentDisplayText(getLessonProgressDisplay(student.lesson_progress))}</td>
        <td class="px-3 py-3 whitespace-nowrap text-xs text-center ${paymentColorClass}">${studentDisplayText(paymentStatus)}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm font-bold">
          <span class="px-2 py-1 rounded-full text-xs ${getLessonCountBadgeColor(lessonCount)}">
            ${studentDisplayText(lessonCount)}回
          </span>
        </td>
        <td class="px-4 py-3 text-sm text-gray-600" style="max-width: 180px;">
          <div class="overflow-x-auto whitespace-nowrap text-xs">${studentDisplayText(datesStr)}</div>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center">
          <div class="lesson-completion-loading" data-student-id="${studentDisplayAttribute(student.student_id)}">
            <i class="fas fa-spinner fa-spin text-gray-400"></i>
          </div>
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          <div class="flex gap-2 justify-center">
            ${notionUrl ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-blue-600 transition" title="${student.customer_link_mode ? '顧客管理' : 'Notion'}ページを開く"><i class="fas fa-file-alt text-lg"></i></a>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-lg"></i></span>'}
            ${discordUrl ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-indigo-600 transition" title="Discordを開く"><i class="fab fa-discord text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-discord text-lg"></i></span>'}
            ${youtubeUrl ? `<a href="${youtubeUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-red-600 transition" title="YouTubeチャンネルを開く"><i class="fab fa-youtube text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-youtube text-lg"></i></span>'}
            ${xUrl ? `<a href="${xUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-black transition" title="X (Twitter)アカウントを開く"><i class="fab fa-twitter text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-twitter text-lg"></i></span>'}
            ${student.student_id ? `<a href="https://vtuber-school-evaluation.onrender.com/evaluation-detail?studentId=${encodeURIComponent(student.student_id)}&amp;month=${encodeURIComponent(getPreviousMonth())}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-orange-600 transition" title="リザルトシステムを開く"><i class="fas fa-chart-bar text-lg"></i></a>` : '<span class="text-gray-300"><i class="fas fa-chart-bar text-lg"></i></span>'}
            ${student.student_id ? `<button data-minutes-read-action="open-student" data-minutes-student-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}" data-minutes-student-name="${escapeHtml(student.name||'').replace(/"/g, '&quot;')}" class="text-gray-600 hover:text-teal-600 transition" title="議事録"><i class="fas fa-file-alt text-lg"></i></button>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-lg"></i></span>'}
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

// Get filtered students
function getFilteredStudents() {
  // Filter by status tab
  let filtered = students;
  
  if (currentTab === 'active') {
    filtered = students.filter(s => s.status === 'アクティブ');
    
    // Apply sub-tab filter for active tab
    if (activeSubTab === 'lesson') {
      filtered = filtered.filter(s => isRegularLessonStudent(s) && s.contract_plan !== 'PROプラン');
    } else if (activeSubTab === 'pro') {
      filtered = filtered.filter(s => s.contract_plan === 'PROプラン');
    } else if (activeSubTab === 'permanent') {
      filtered = filtered.filter(s => s.contract_plan === '永久会員');
    } else if (activeSubTab === 'entry') {
      filtered = filtered.filter(s => s.contract_plan === 'エントリープラン');
    } else if (activeSubTab === 'enrolled') {
      filtered = filtered.filter(s => s.contract_plan === '在籍プラン');
    }
  } else if (currentTab === 'preparing') {
    filtered = students.filter(s => s.status === 'レッスン準備中');
  } else if (currentTab === 'suspended') {
    filtered = students.filter(s => s.status === '休会');
  } else if (currentTab === 'graduated') {
    filtered = students.filter(s => s.status === '正規退会');
  } else if (currentTab === 'cancelled') {
    filtered = students.filter(s => s.status === '無断キャンセル');
  }
  
  // Filter by tutor
  if (selectedTutor !== 'all') {
    filtered = filtered.filter(s => s.homeroom_tutor === selectedTutor);
  }
  
  // Filter by reservation count (only for reservations page)
  if (currentPage === 'reservations' && reservationCountFilter !== 'all') {
    filtered = filtered.filter(s => {
      const lessonCount = lessonStats[s.student_id] || 0;
      if (reservationCountFilter === 'above2') {
        return lessonCount >= 2;
      } else if (reservationCountFilter === 'below2') {
        return lessonCount < 2;
      }
      return true;
    });
  }
  
  // Apply column filters (only on students page)
  if (currentPage === 'students') {
    // Apply survey filter for unreplied students
    if (surveyFilter === 'unreplied') {
      console.log('[Survey Filter] Before filter:', filtered.length, 'students');
      const beforeCount = filtered.length;
      
      filtered = filtered.filter(s => {
        const stats = surveyStatsCache[s.student_id];
        const hasStats = !!stats;
        const notReplied = stats && !stats.respondedThisMonth;
        
        if (!hasStats && s.student_id) {
          console.log('[Survey Filter] Missing stats for:', s.student_id, s.name);
        }
        
        return notReplied;
      });
      
      console.log('[Survey Filter] After filter:', filtered.length, 'students (filtered out', beforeCount - filtered.length, ')');
    }
    
    Object.keys(columnFilters).forEach(column => {
      const filterValue = columnFilters[column];
      if (filterValue && filterValue !== 'all') {
        filtered = filtered.filter(s => {
          let value = s[column];
          
          // Convert homeroom_tutor to display name for comparison
          if (column === 'homeroom_tutor') {
            value = getTutorDisplayName(value);
          }
          
          if (!value) return false;
          
          // Support partial match (case-insensitive)
          const valueStr = value.toString().toLowerCase();
          const filterStr = filterValue.toString().toLowerCase();
          
          return valueStr.includes(filterStr);
        });
      }
    });
    
    // Apply sorting
    if (sortColumn) {
      filtered.sort((a, b) => {
        let aVal = a[sortColumn];
        let bVal = b[sortColumn];
        
        // Handle null/undefined values
        if (aVal === null || aVal === undefined) aVal = '';
        if (bVal === null || bVal === undefined) bVal = '';
        
        // Special handling for numeric fields
        if (['lesson_progress', 'result_absence'].includes(sortColumn)) {
          aVal = parseInt(aVal) || 0;
          bVal = parseInt(bVal) || 0;
        }
        
        // Special handling for date fields
        if (sortColumn === 'lesson_start_date') {
          aVal = aVal ? new Date(aVal) : new Date(0);
          bVal = bVal ? new Date(bVal) : new Date(0);
        }
        
        // Calculate continued_months for sorting
        if (sortColumn === 'continued_months') {
          aVal = calculateContinuedMonths(a.lesson_start_date, a.suspension_months || 0);
          bVal = calculateContinuedMonths(b.lesson_start_date, b.suspension_months || 0);
        }
        
        // Compare
        if (aVal < bVal) return sortDirection === 'asc' ? -1 : 1;
        if (aVal > bVal) return sortDirection === 'asc' ? 1 : -1;
        return 0;
      });
    }
  }
  
  // 生徒名・学籍番号の横断検索（予約管理・生徒管理ページ共通）
  if (studentSearchQuery.trim()) {
    const q = studentSearchQuery.trim().toLowerCase();
    filtered = filtered.filter(s =>
      (s.name         && s.name.toLowerCase().includes(q)) ||
      (s.student_id   && s.student_id.toLowerCase().includes(q))
    );
  }

  return filtered;
}

// Get tutor display name from tutor_name field
function getTutorDisplayName(notionName) {
  if (!notionName) return '-';
  
  // Find matching tutor by notion_name
  const tutor = tutors.find(t => t.notion_name === notionName);
  
  if (tutor && tutor.tutor_name) {
    return tutor.tutor_name;
  }
  
  // Fallback: format notion_name (先生XXX → XXX先生)
  if (notionName.startsWith('先生')) {
    return notionName.substring(2) + '先生';
  }
  
  return notionName;
}

// Get tab title
function getTabTitle() {
  const titles = {
    'active': 'アクティブ生徒一覧',
    'preparing': 'レッスン準備中生徒一覧',
    'suspended': '休会生徒一覧',
    'graduated': '正規退会生徒一覧',
    'cancelled': '無断キャンセル生徒一覧'
  };
  return titles[currentTab] || '生徒一覧';
}

// Render active sub-tabs (for active tab only)
function renderActiveSubTabs() {
  if (currentTab !== 'active') return '';
  
  const activeStudents = students.filter(s => s.status === 'アクティブ');
  const lessonCount = activeStudents.filter(s => isRegularLessonStudent(s) && s.contract_plan !== 'PROプラン').length;
  const entryCount = activeStudents.filter(s => s.contract_plan === 'エントリープラン').length;
  const proCount = activeStudents.filter(s => s.contract_plan === 'PROプラン').length;
  const permanentCount = activeStudents.filter(s => s.contract_plan === '永久会員').length;
  const enrolledCount = activeStudents.filter(s => s.contract_plan === '在籍プラン').length;
  
  return `
    <div class="mt-3 pt-3 border-t border-gray-200">
      <div class="flex gap-2">
        <button data-student-view-action="active-tab" data-student-plan="lesson" class="px-4 py-2 rounded-lg font-semibold text-sm transition ${activeSubTab === 'lesson' ? 'bg-green-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100'}">
          <i class="fas fa-book-open mr-2"></i>レッスン中 (${lessonCount})
        </button>
        <button data-student-view-action="active-tab" data-student-plan="pro" class="px-4 py-2 rounded-lg font-semibold text-sm transition ${activeSubTab === 'pro' ? 'bg-blue-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100'}">
          <i class="fas fa-star mr-2"></i>PROプラン (${proCount})
        </button>
        <button data-student-view-action="active-tab" data-student-plan="permanent" class="px-4 py-2 rounded-lg font-semibold text-sm transition ${activeSubTab === 'permanent' ? 'bg-purple-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100'}">
          <i class="fas fa-crown mr-2"></i>永久会員 (${permanentCount})
        </button>
        <button data-student-view-action="active-tab" data-student-plan="enrolled" class="px-4 py-2 rounded-lg font-semibold text-sm transition ${activeSubTab === 'enrolled' ? 'bg-indigo-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100'}">
          <i class="fas fa-user-clock mr-2"></i>在籍プラン (${enrolledCount})
        </button>
        <button data-student-view-action="active-tab" data-student-plan="entry" class="px-4 py-2 rounded-lg font-semibold text-sm transition ${activeSubTab === 'entry' ? 'bg-teal-600 text-white' : 'bg-gray-50 text-gray-700 hover:bg-gray-100'}">
          <i class="fas fa-door-open mr-2"></i>エントリープラン (${entryCount})
        </button>
      </div>
    </div>
  `;
}

// Render contract plan tabs (kept for backward compatibility, now unused)
function renderContractPlanTabs() {
  return '';
}

// Switch tab
function switchTab(tab) {
  currentTab = tab;
  // Reset sub-tab when switching main tabs
  if (tab === 'active') {
    activeSubTab = 'lesson';
  }
  renderApp();
}

// Switch active sub-tab
function switchActiveSubTab(subTab) {
  activeSubTab = subTab;
  renderApp();
}

// Get lesson count color class
function getLessonCountColor(count) {
  if (count === 0) return 'bg-red-50';
  if (count === 1) return 'bg-yellow-50';
  if (count >= 3) return 'bg-cyan-50'; // Changed from bg-yellow-100 to cyan
  return '';
}

// Get lesson count badge color
function getLessonCountBadgeColor(count) {
  if (count === 0) return 'bg-red-200 text-red-800';
  if (count === 1) return 'bg-yellow-200 text-yellow-800';
  if (count >= 3) return 'bg-cyan-200 text-cyan-800'; // Changed from yellow to cyan
  return 'bg-gray-200 text-gray-800';
}

// Get lesson progress display text
function getLessonProgressDisplay(progress) {
  if (!progress) return '-';
  if (progress === 'Proプラン') return 'Proプラン';
  return `レッスン${progress}`;
}

// Get lesson progress CSS class (no color for Pro plan)
function getLessonProgressClass(progress) {
  if (!progress) return 'text-gray-400';
  if (progress === 'Proプラン') return 'text-gray-700';
  return 'text-blue-600';
}

// Get lesson section (C/B/A/Pro) — same rules as _handoverProgressBadge()
function getLessonSection(progress, isPro) {
  if (isPro || progress === 'Proプラン') return { label: 'Pro', cls: 'bg-purple-100 text-purple-700' };
  const p = parseInt(progress, 10);
  if (isNaN(p)) return null;
  if (p <= 9)  return { label: 'C', cls: 'bg-gray-200 text-gray-700' };
  if (p <= 18) return { label: 'B', cls: 'bg-blue-100 text-blue-700' };
  if (p <= 28) return { label: 'A', cls: 'bg-green-100 text-green-700' };
  return { label: 'Pro', cls: 'bg-purple-100 text-purple-700' };
}

// Get previous month in YYYY-MM format for result system
function getPreviousMonth() {
  const now = new Date();
  const prevMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const year = prevMonth.getFullYear();
  const month = String(prevMonth.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}

// Calculate continued months from lesson start date (minus suspension months)
// Start month counts as month 1
function calculateContinuedMonths(startDate, suspensionMonths = 0) {
  if (!startDate) return 0;
  
  try {
    const start = new Date(startDate);
    const now = new Date();
    
    const yearsDiff = now.getFullYear() - start.getFullYear();
    const monthsDiff = now.getMonth() - start.getMonth();
    
    let totalMonths = yearsDiff * 12 + monthsDiff;
    
    // If current day is before start day, subtract one month
    if (now.getDate() < start.getDate()) {
      totalMonths = totalMonths - 1;
    }
    
    // Add 1 to include the start month (start month = month 1)
    totalMonths = totalMonths + 1;
    
    // Subtract suspension months
    totalMonths = totalMonths - suspensionMonths;
    
    return Math.max(0, totalMonths);
  } catch (error) {
    console.error('Error calculating continued months:', error);
    return 0;
  }
}

// Format date to YYYY-MM-DD
function formatDate(dateString) {
  if (!dateString) return '-';
  try {
    const date = new Date(dateString);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  } catch (error) {
    return dateString;
  }
}

/**
 * Format date for month input (YYYY-MM)
 */
function formatDateForMonthInput(dateStr) {
  if (!dateStr) return '';
  try {
    const date = new Date(dateStr);
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    return `${year}-${month}`;
  } catch (error) {
    return '';
  }
}

/**
 * Update PRO plan start date for a student
 */
const proPlanPendingWrites = new Set();
async function updateProPlanStartDate(studentId, monthValue, input) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'students' ||
      typeof studentId !== 'string' || !studentId || !input || input.disabled || !root.contains(input) ||
      input.dataset.studentProPlanId !== studentId || input.value !== monthValue || typeof monthValue !== 'string' ||
      (monthValue && !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(monthValue))) return;
  const student = getFilteredStudents().find(row => row.student_id === studentId);
  if (!student) return;
  if (proPlanPendingWrites.has(studentId)) return;
  const token = sessionToken, id = currentUser.id, role = currentUser.role, notionName = currentUser.notion_name;
  const previous = student.pro_plan_start_date, previousMonths = student.pro_plan_continued_months, tutor = student.homeroom_tutor;
  const current = () => sessionToken === token && currentUser?.id === id && currentUser?.role === role && currentUser?.notion_name === notionName &&
    currentPage === 'students' && document.getElementById('content') === root && root.contains(input) && input.value === monthValue &&
    input.dataset.studentProPlanId === studentId && getFilteredStudents().includes(student) && student.student_id === studentId &&
    student.homeroom_tutor === tutor && student.pro_plan_start_date === previous && student.pro_plan_continued_months === previousMonths;
  const restore = () => { if (current()) input.value = previous ? formatDateForMonthInput(previous) : ''; };
  if (!monthValue && (!confirm('PROプラン開始日をクリアしますか？') || !current())) { restore(); return; }
  if (!current() || proPlanPendingWrites.has(studentId)) return;
  proPlanPendingWrites.add(studentId); input.disabled = true;
  try {
    const response = await axios.patch(`${API_BASE}/api/students/${encodeURIComponent(studentId)}/pro-plan`, {
      proPlanStartDate: monthValue ? `${monthValue}-01` : null
    }, { headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;
    const updated = response.data.data;
    if (!response.data.success || !updated || updated.student_id !== studentId) throw new Error('PRO update rejected');
    student.pro_plan_start_date = updated.pro_plan_start_date;
    student.pro_plan_continued_months = updated.pro_plan_continued_months;
    showAlert('success', 'PROプラン開始日を更新しました');
    renderStudentsPage();
  } catch {
    if (!current()) return;
    console.error('PRO plan update failed');
    showAlert('error', 'PROプラン開始日の更新に失敗しました');
    restore();
  } finally {
    proPlanPendingWrites.delete(studentId);
    if (document.getElementById('content') === root && root.contains(input)) input.disabled = false;
  }
}

// Format month
function formatMonth(date) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1;
  return `${year}年 ${month}月`;
}

// Change month
async function changeMonth(delta) {
  if (!sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || !['reservations', 'students'].includes(currentPage) ||
      ![-1, 1].includes(delta) || !document.getElementById('current-month-display')) return;
  currentMonth = new Date(currentMonth.getFullYear(), currentMonth.getMonth() + delta, 1);
  const current = beginLessonMonthRead('navigation');
  if (!current) return;
  document.getElementById('current-month-display').textContent = formatMonth(currentMonth);
  try {
    const statsLoaded = await loadLessonStats();
    if (!current()) return;
    if (statsLoaded === false) { alert('月の切り替えに失敗しました'); return; }
    const datesLoaded = await loadLessonDates();
    if (!current()) return;
    if (datesLoaded === false) { alert('月の切り替えに失敗しました'); return; }
    renderApp();
  } catch {
    if (!current()) return;
    console.error('Error changing month');
    alert('月の切り替えに失敗しました');
  }
}

// Filter by tutor
async function filterByTutor(tutor) {
  selectedTutor = tutor;
  await renderApp();
}

// Refresh data
async function refreshData() {
  const btn = event.target;
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>更新中...';
  
  try {
    // Tutor同期を個別に実行して結果を取得
    const tutorSyncRes = ['admin', 'leader'].includes(currentUser?.role)
      ? await axios.get(`${API_BASE}/api/tutors/sync`) : null;
    
    // その他のデータ同期
    await loadInitialData();
    await renderApp();
    
    // 同期結果を通知
    let message = 'データを更新しました';
    if (tutorSyncRes?.data?.deleted > 0) {
      message += `\n\n⚠️ ${tutorSyncRes.data.deleted}人のTutorがスプレッドシートから削除されたため、DBからも削除されました`;
    }
    alert(message);
  } catch (error) {
    console.error('Error refreshing data:', error);
    alert('データの更新に失敗しました');
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-sync-alt mr-2"></i>データ更新';
  }
}

// Send reminders
async function sendReminders() {
  if (!confirm('明日のレッスンリマインドを送信しますか？')) {
    return;
  }
  
  const btn = event.target;
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>送信中...';
  
  try {
    const res = await axios.post(`${API_BASE}/api/reminders/send`);
    alert(res.data.message);
  } catch (error) {
    console.error('Error sending reminders:', error);
    alert('リマインドの送信に失敗しました: ' + error.message);
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-bell mr-2"></i>リマインド送信';
  }
}

// Send daily statistics report
async function sendStatsReport() {
  if (!confirm('日次統計レポートをDiscordに送信しますか？')) {
    return;
  }
  
  const btn = event.target;
  btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>送信中...';
  
  try {
    const res = await axios.post(`${API_BASE}/api/stats/send`);
    alert(res.data.message || '日次統計レポートを送信しました');
  } catch (error) {
    console.error('Error sending stats report:', error);
    alert('統計レポートの送信に失敗しました: ' + (error.response?.data?.error || error.message));
  } finally {
    btn.disabled = false;
    btn.innerHTML = '<i class="fas fa-paper-plane mr-2"></i>日次統計レポート送信';
  }
}

// ========== Students Page ==========

// Render Students Page (without payment status, reservations, and lesson dates)
function renderStudentsPage() {
  const content = document.getElementById('content');
  
  content.innerHTML = `
    <!-- Controls -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <!-- Tutor Filter -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-filter mr-2"></i>
            担当Tutor絞り込み
          </label>
          <select id="tutor-filter-students" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
            <option value="all" ${selectedTutor === 'all' ? 'selected' : ''}>すべてのTutor</option>
            ${getTutorOptions()}
          </select>
        </div>
      </div>

      <!-- Actions -->
      <div class="mt-4 flex gap-2 flex-wrap">
        <button onclick="refreshData()" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
          <i class="fas fa-sync-alt mr-2"></i>データ更新
        </button>
        <button data-student-filter-action="clear-all" class="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition" id="clear-filters-btn">
          <i class="fas fa-times-circle mr-2"></i>フィルター・ソートをクリア
        </button>
      </div>

      <!-- 生徒検索 -->
      <div class="mt-3 flex gap-2 items-center">
        <div class="relative flex-1 max-w-sm">
          <i class="fas fa-search absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 text-sm"></i>
          <input id="student-search-students" type="text"
                 placeholder="生徒名・学籍番号で検索..."
                 value="${escapeHtml(studentSearchQuery).replace(/"/g, '&quot;')}"
                 data-student-search-view="students"
                 class="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 focus:border-transparent">
        </div>
        ${studentSearchQuery ? `
        <button data-student-view-action="clear-search" data-student-search-view="students"
                class="px-3 py-2 text-sm bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 flex items-center gap-1">
          <i class="fas fa-times"></i>クリア
        </button>` : ''}
      </div>
    </div>

    <!-- 生徒一覧コンテンツ -->
    <div id="studentsMainContent">

    <!-- Statistics (only Active students with レッスン中 or PROプラン) -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chart-bar mr-2"></i>
        統計情報 <span class="text-sm text-gray-500">(アクティブ・レッスン中/PROプランのみ)</span>
      </h2>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${renderStudentStatistics()}
      </div>
    </div>

    <!-- Progress Status Legend -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-lg font-bold text-gray-800 mb-3">
        <i class="fas fa-info-circle mr-2"></i>
        レッスン進捗状況の色分け
      </h2>
      <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div class="flex items-center gap-3 p-3 bg-blue-50 border border-blue-200 rounded-lg">
          <div class="w-8 h-8 bg-blue-100 rounded flex items-center justify-center">
            <i class="fas fa-check text-blue-600"></i>
          </div>
          <div>
            <div class="font-semibold text-gray-800">正常</div>
            <div class="text-xs text-gray-600">進捗目安の70%以上</div>
          </div>
        </div>
        <div class="flex items-center gap-3 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
          <div class="w-8 h-8 bg-yellow-100 rounded flex items-center justify-center">
            <i class="fas fa-exclamation text-yellow-600"></i>
          </div>
          <div>
            <div class="font-semibold text-gray-800">遅い</div>
            <div class="text-xs text-gray-600">進捗目安の40%～69%</div>
          </div>
        </div>
        <div class="flex items-center gap-3 p-3 bg-red-50 border border-red-200 rounded-lg">
          <div class="w-8 h-8 bg-red-100 rounded flex items-center justify-center">
            <i class="fas fa-exclamation-triangle text-red-600"></i>
          </div>
          <div>
            <div class="font-semibold text-gray-800">非常に遅い</div>
            <div class="text-xs text-gray-600">進捗目安の40%未満</div>
          </div>
        </div>
      </div>
      <div class="mt-3 text-sm text-gray-600 bg-gray-50 p-3 rounded">
        <i class="fas fa-lightbulb mr-2 text-yellow-500"></i>
        <span class="font-semibold">進捗目安の計算式:</span> 継続月数 × 2
        <span class="ml-2 text-gray-500">（例: 5ヶ月継続 → 10レッスンが目安、7レッスン = 70% = 正常）</span>
      </div>
    </div>

    <!-- Status Tabs -->
    <div class="bg-white rounded-lg shadow-md p-2 mb-6">
      <div class="flex flex-wrap gap-2">
        <button data-student-view-action="status-tab" data-student-status="active" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'active' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-check-circle mr-2"></i>アクティブ
        </button>
        <button data-student-view-action="status-tab" data-student-status="preparing" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'preparing' ? 'bg-orange-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-clock mr-2"></i>レッスン準備中
        </button>
        <button data-student-view-action="status-tab" data-student-status="suspended" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'suspended' ? 'bg-yellow-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-pause-circle mr-2"></i>休会
        </button>
        <button data-student-view-action="status-tab" data-student-status="graduated" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'graduated' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-user-graduate mr-2"></i>正規退会
        </button>
        <button data-student-view-action="status-tab" data-student-status="cancelled" class="px-6 py-3 rounded-lg font-semibold transition ${currentTab === 'cancelled' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-user-times mr-2"></i>無断キャンセル
        </button>
      </div>
      ${renderActiveSubTabs()}
    </div>

    <!-- Student List -->
    <div class="bg-white rounded-lg shadow-md p-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-list mr-2"></i>
        ${getTabTitle()}
      </h2>
      ${renderContractPlanTabs()}
      
      <!-- Sort & Filter Controls -->
      <div class="bg-gray-50 rounded-lg p-4 mb-4">
        <div class="flex flex-wrap gap-2 items-center text-sm">
          <span class="font-semibold text-gray-700">
            <i class="fas fa-sort mr-1"></i>並び替え:
          </span>
          <button data-student-filter-action="sort" data-student-filter-column="student_id" class="px-3 py-1 text-xs rounded ${sortColumn === 'student_id' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            学籍番号 ${sortColumn === 'student_id' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
          </button>
          <button data-student-filter-action="sort" data-student-filter-column="name" class="px-3 py-1 text-xs rounded ${sortColumn === 'name' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            生徒名 ${sortColumn === 'name' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
          </button>
          <button data-student-filter-action="sort" data-student-filter-column="lesson_progress" class="px-3 py-1 text-xs rounded ${sortColumn === 'lesson_progress' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            レッスン進捗 ${sortColumn === 'lesson_progress' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
          </button>
          <button data-student-filter-action="sort" data-student-filter-column="continued_months" class="px-3 py-1 text-xs rounded ${sortColumn === 'continued_months' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            継続月数 ${sortColumn === 'continued_months' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
          </button>
          <button data-student-filter-action="sort" data-student-filter-column="result_overall" class="px-3 py-1 text-xs rounded ${sortColumn === 'result_overall' ? 'bg-blue-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            リザルト ${sortColumn === 'result_overall' ? (sortDirection === 'asc' ? '↑' : '↓') : ''}
          </button>
          
          <span class="font-semibold text-gray-700 ml-4">
            <i class="fas fa-filter mr-1"></i>フィルター:
          </span>
          <button data-student-filter-action="open" data-student-filter-column="student_id" class="px-3 py-1 text-xs rounded ${columnFilters.student_id ? 'bg-green-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            学籍番号 ${columnFilters.student_id ? '✓' : ''}
          </button>
          <button data-student-filter-action="open" data-student-filter-column="name" class="px-3 py-1 text-xs rounded ${columnFilters.name ? 'bg-green-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            生徒名 ${columnFilters.name ? '✓' : ''}
          </button>
          <button data-student-filter-action="open" data-student-filter-column="status" class="px-3 py-1 text-xs rounded ${columnFilters.status ? 'bg-green-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            ステータス ${columnFilters.status ? '✓' : ''}
          </button>
          <button data-student-filter-action="open" data-student-filter-column="homeroom_tutor" class="px-3 py-1 text-xs rounded ${columnFilters.homeroom_tutor ? 'bg-green-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            Tutor ${columnFilters.homeroom_tutor ? '✓' : ''}
          </button>
          <button data-student-filter-action="survey" class="px-3 py-1 text-xs rounded ${surveyFilter === 'unreplied' ? 'bg-red-600 text-white' : 'bg-white text-gray-700'} hover:shadow transition">
            アンケート未回答 ${surveyFilter === 'unreplied' ? '✓' : ''}
          </button>
        </div>
      </div>
      
      <!-- Student Cards Container -->
      <div id="students-cards-container" class="space-y-2">
        ${renderStudentRowsSimple()}
      </div>
      
      <!-- Old Table (Hidden for reference) -->
      <div class="hidden overflow-x-auto">
        <table class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>学籍番号</span>
                  <button data-student-filter-action="sort" data-student-filter-column="student_id" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'student_id' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="student_id" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.student_id ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>生徒名</span>
                  <button data-student-filter-action="sort" data-student-filter-column="name" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'name' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="name" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.name ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>ステータス</span>
                  <button data-student-filter-action="sort" data-student-filter-column="status" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'status' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="status" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.status ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>契約プラン</span>
                  <button data-student-filter-action="sort" data-student-filter-column="contract_plan" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'contract_plan' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="contract_plan" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.contract_plan ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>キャラ名</span>
                  <button data-student-filter-action="sort" data-student-filter-column="character_name" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'character_name' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="character_name" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.character_name ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center gap-2">
                  <span>担任Tutor</span>
                  <button data-student-filter-action="sort" data-student-filter-column="homeroom_tutor" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'homeroom_tutor' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="homeroom_tutor" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.homeroom_tutor ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>レッスン進捗</span>
                  <button data-student-filter-action="sort" data-student-filter-column="lesson_progress" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'lesson_progress' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>開始日</span>
                  <button data-student-filter-action="sort" data-student-filter-column="lesson_start_date" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'lesson_start_date' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-2 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>継続月数</span>
                  <button data-student-filter-action="sort" data-student-filter-column="continued_months" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'continued_months' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider bg-purple-50">
                <div class="flex items-center justify-center gap-2">
                  <span class="text-purple-700">PROプラン<br>開始日</span>
                  <button data-student-filter-action="sort" data-student-filter-column="pro_plan_start_date" class="hover:text-purple-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'pro_plan_start_date' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider bg-purple-50">
                <div class="flex items-center justify-center gap-2">
                  <span class="text-purple-700">PROプラン<br>継続月数</span>
                  <button data-student-filter-action="sort" data-student-filter-column="pro_plan_continued_months" class="hover:text-purple-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'pro_plan_continued_months' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-2 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>リザルト総合</span>
                  <button data-student-filter-action="sort" data-student-filter-column="result_overall" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'result_overall' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                  <button data-student-filter-action="open" data-student-filter-column="result_overall" class="hover:text-blue-600 transition">
                    <i class="fas fa-filter ${columnFilters.result_overall ? 'text-blue-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-2 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>わなみさん</span>
                  <button data-student-filter-action="sort" data-student-filter-column="wanami_usage" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'wanami_usage' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <span>欠席回数</span>
                  <button data-student-filter-action="sort" data-student-filter-column="result_absence" class="hover:text-blue-600 transition">
                    <i class="fas fa-sort ${sortColumn === 'result_absence' ? (sortDirection === 'asc' ? 'fa-sort-up' : 'fa-sort-down') : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <i class="fas fa-clipboard-check text-blue-600"></i>
                  <span>アンケート</span>
                  <button data-student-filter-action="survey" class="hover:text-blue-600 transition" title="今月未回答でフィルター">
                    <i class="fas fa-filter ${surveyFilter === 'unreplied' ? 'text-red-600' : ''}"></i>
                  </button>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">
                <div class="flex items-center justify-center gap-2">
                  <i class="fas fa-dice text-purple-600"></i>
                  <span>ルーレット</span>
                </div>
              </th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">リンク</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            <!-- Old table rows removed - now using cards above -->
          </tbody>
        </table>
      </div>
      
      <!-- Filter Modals -->
      <div id="filter-modal" class="hidden fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center" data-student-filter-backdrop>
        <div class="bg-white rounded-lg shadow-xl p-6 max-w-md w-full mx-4">
          <div class="flex items-center justify-between mb-4">
            <h3 class="text-lg font-bold text-gray-800" id="filter-modal-title">フィルター</h3>
            <button data-student-filter-action="close" class="text-gray-400 hover:text-gray-600">
              <i class="fas fa-times text-xl"></i>
            </button>
          </div>
          <div id="filter-modal-content"></div>
          <div class="flex gap-2 mt-4">
            <button data-student-filter-action="apply" class="flex-1 px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
              <i class="fas fa-check mr-2"></i>適用
            </button>
            <button data-student-filter-action="clear" class="flex-1 px-4 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition">
              <i class="fas fa-times mr-2"></i>クリア
            </button>
          </div>
        </div>
      </div>
    </div>
    
    <!-- Roulette Eligibility Criteria -->
    <div class="bg-gradient-to-r from-purple-50 to-pink-50 rounded-lg shadow-md p-6 mt-6">
      <h3 class="text-lg font-bold text-purple-800 mb-3 flex items-center">
        <i class="fas fa-dice mr-2"></i>
        ルーレット特典の達成条件
      </h3>
      <div class="bg-white rounded-lg p-4 space-y-3">
        <div class="flex items-start gap-3">
          <div class="flex-shrink-0 w-8 h-8 bg-purple-100 rounded-full flex items-center justify-center">
            <span class="text-purple-600 font-bold">1</span>
          </div>
          <div class="flex-1">
            <div class="font-semibold text-gray-800">ステータスが「アクティブ」</div>
            <div class="text-sm text-gray-600 mt-1">休会中や退会済みの生徒は対象外です</div>
          </div>
        </div>
        <div class="flex items-start gap-3">
          <div class="flex-shrink-0 w-8 h-8 bg-purple-100 rounded-full flex items-center justify-center">
            <span class="text-purple-600 font-bold">2</span>
          </div>
          <div class="flex-1">
            <div class="font-semibold text-gray-800">延長審査結果が「延長」</div>
            <div class="text-sm text-gray-600 mt-1">延長審査に合格している必要があります</div>
          </div>
        </div>
        <div class="flex items-start gap-3">
          <div class="flex-shrink-0 w-8 h-8 bg-purple-100 rounded-full flex items-center justify-center">
            <span class="text-purple-600 font-bold">3</span>
          </div>
          <div class="flex-1">
            <div class="font-semibold text-gray-800">アンケート回答条件</div>
            <div class="text-sm text-gray-600 mt-2 space-y-2">
              <div class="bg-blue-50 p-2 rounded">
                <span class="font-semibold">① 2026/3までにレッスン開始した生徒</span>
                <div class="ml-2">→ 回答率80%以上（例: 10ヶ月継続 → 8回以上）</div>
              </div>
              <div class="bg-green-50 p-2 rounded">
                <span class="font-semibold">② 2026/4以降にレッスン開始する生徒</span>
                <div class="ml-2">→ 6カ月連続でアンケートを回答</div>
              </div>
              <div class="bg-yellow-50 p-2 rounded">
                <span class="font-semibold">③ 2026/3までに開始で継続月数6カ月未満の生徒</span>
                <div class="ml-2">→ 2026/4から継続月数が6カ月になるまで回答率100%</div>
              </div>
              <div class="bg-purple-50 p-2 rounded mt-2">
                <i class="fas fa-info-circle mr-1"></i>
                <span class="font-semibold text-purple-700">条件達成後のリセット</span>
                <div class="ml-5 text-xs">一度条件を達成して特典を送付すると、以降は「6カ月連続でアンケート回答」が共通条件になります</div>
              </div>
            </div>
          </div>
        </div>
        <div class="border-t pt-3 mt-3">
          <div class="flex items-start gap-3">
            <div class="flex-shrink-0">
              <i class="fas fa-gift text-yellow-500 text-xl"></i>
            </div>
            <div class="flex-1">
              <div class="font-semibold text-gray-800 mb-2">当選確率</div>
              <div class="grid grid-cols-2 gap-2 text-sm">
                <div class="bg-yellow-50 p-2 rounded">
                  <span class="font-bold text-yellow-600">リザルト総合「S」</span>
                  <div class="text-gray-600">→ 当選確率 <span class="font-bold text-yellow-600">100%</span></div>
                </div>
                <div class="bg-green-50 p-2 rounded">
                  <span class="font-bold text-green-600">リザルト総合「A」「B」</span>
                  <div class="text-gray-600">→ 当選確率 <span class="font-bold text-green-600">50%</span></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    </div><!-- /studentsMainContent -->
  `;
  
  // Set tutor filter and add event listener
  const selectElement = document.getElementById('tutor-filter-students');
  if (selectElement) {
    selectElement.value = selectedTutor;
    selectElement.addEventListener('change', async (e) => {
      await filterByTutor(e.target.value);
    });
  }
  
  // Load Wanami usage data asynchronously (batch load for all students)
  loadWanamiUsageDataBatch();
  
  // Load survey stats asynchronously (batch load for all students)
  loadSurveyStats();
  
  // Load red list data asynchronously
  loadRedListData();
}

// Load Wanami usage data for all visible students (batch mode with cache)
let wanamiBatchReadGeneration = 0;
async function loadWanamiUsageDataBatch() {
  const generation = ++wanamiBatchReadGeneration, root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'students') return;
  const cells = Array.from(root.querySelectorAll('.wanami-usage-loading'));
  if (!cells.length) return;
  const token = sessionToken, id = currentUser.id, role = currentUser.role, selected = [...getFilteredStudents()];
  const studentIds = selected.map(row => row.student_id);
  const snapshots = cells.map(cell => [cell, cell.dataset.studentId]);
  const current = () => generation === wanamiBatchReadGeneration && sessionToken === token && currentUser?.id === id &&
    currentUser?.role === role && currentPage === 'students' && document.getElementById('content') === root &&
    (() => { const now = getFilteredStudents(); return now.length === selected.length && now.every((row, i) => row === selected[i] && row.student_id === studentIds[i]); })() &&
    snapshots.every(([cell, studentId]) => root.contains(cell) && cell.dataset.studentId === studentId);
  try {
    const response = await axios.get('/api/students/wanami-usage-all');
    if (!current()) return;
    if (!response.data.success || !response.data.data?.usage_counts || typeof response.data.data.usage_counts !== 'object') throw new Error('Wanami lookup rejected');
    const counts = response.data.data.usage_counts;
    snapshots.forEach(([cell, studentId]) => {
      if (!studentId) return;
      const count = Object.prototype.hasOwnProperty.call(counts, studentId) ? counts[studentId] : 0;
      cell.innerHTML = `<span class="font-semibold text-blue-600 cursor-pointer hover:underline" data-student-history-action="wanami" data-student-history-id="${escapeHtml(studentId).replace(/"/g, '&quot;')}">${escapeHtml(String(count || 0))}回</span>`;
      cell.classList.remove('text-gray-400'); cell.classList.remove('wanami-usage-loading');
    });
  } catch {
    if (!current()) return;
    console.error('Wanami usage lookup failed');
    cells.forEach(cell => { cell.textContent = '-'; cell.classList.remove('text-gray-400'); cell.classList.remove('wanami-usage-loading'); });
  }
}

// Show Wanami usage history modal
async function showWanamiHistory(studentId) {
  try {
    const response = await axios.get(`/api/students/${studentId}/wanami-history`);
    
    if (!response.data.success || response.data.data.history.length === 0) {
      showAlert('この生徒の使用履歴がありません', 'info');
      return;
    }
    
    const history = response.data.data.history;
    const student = students.find(s => s.student_id === studentId);
    const studentName = student ? student.name : studentId;
    
    const historyRows = history.map(h => `
      <tr class="hover:bg-gray-50">
        <td class="px-4 py-3 text-center text-sm text-gray-900">${h.year}年${h.month}月</td>
        <td class="px-4 py-3 text-center text-sm font-semibold text-blue-600">${h.count}回</td>
      </tr>
    `).join('');
    
    const modalHtml = `
      <div id="wanami-history-modal" class="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full z-50">
        <div class="relative top-20 mx-auto p-5 border w-96 shadow-lg rounded-md bg-white">
          <div class="mt-3">
            <h3 class="text-lg font-bold text-gray-900 mb-4">
              <i class="fas fa-history mr-2"></i>${escapeHtml(studentName)}様 - わなみさん使用履歴
            </h3>
            <div class="mt-2 max-h-96 overflow-y-auto">
              <table class="min-w-full divide-y divide-gray-200">
                <thead class="bg-gray-50">
                  <tr>
                    <th class="px-4 py-2 text-center text-xs font-medium text-gray-500 uppercase">月</th>
                    <th class="px-4 py-2 text-center text-xs font-medium text-gray-500 uppercase">使用回数</th>
                  </tr>
                </thead>
                <tbody class="bg-white divide-y divide-gray-200">
                  ${historyRows}
                </tbody>
              </table>
            </div>
            <div class="mt-4 flex justify-end">
              <button data-student-history-action="close-wanami" class="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition">
                <i class="fas fa-times mr-2"></i>閉じる
              </button>
            </div>
          </div>
        </div>
      </div>
    `;
    
    document.body.insertAdjacentHTML('beforeend', modalHtml);
  } catch (error) {
    console.error('Error showing Wanami history');
    showAlert('使用履歴の取得に失敗しました', 'error');
  }
}

// Close Wanami history modal
function closeWanamiHistoryModal() {
  const modal = document.getElementById('wanami-history-modal');
  if (modal) {
    modal.remove();
  }
}

// Render student statistics (simpler version without lesson counts)
function renderStudentStatistics() {
  const activeStudents = students.filter(isRegularLessonStudent);

  const total = activeStudents.length;
  
  // Count by contract plan subcategories
  const lessonStudents = activeStudents.filter(s => s.contract_plan !== 'PROプラン').length;
  const proStudents = activeStudents.filter(s => s.contract_plan === 'PROプラン').length;

  // Section counts (C/B/A/Pro) using getLessonSection()
  let sectionC = 0, sectionB = 0, sectionA = 0, sectionPro = 0;
  activeStudents.forEach(s => {
    const isPro = s.contract_plan === 'PROプラン';
    const sec = getLessonSection(s.lesson_progress, isPro);
    if (!sec) return;
    if (sec.label === 'C')        sectionC++;
    else if (sec.label === 'B')   sectionB++;
    else if (sec.label === 'A')   sectionA++;
    else if (sec.label === 'Pro') sectionPro++;
  });

  return `
    <div class="bg-blue-50 p-4 rounded-lg">
      <div class="text-sm text-gray-600 mb-1">総生徒数</div>
      <div class="text-3xl font-bold text-blue-600">${total}名</div>
      <div class="text-xs text-gray-500 mt-1">アクティブ・レッスン中/PROプラン</div>
    </div>
    <div class="bg-green-50 p-4 rounded-lg">
      <div class="text-sm text-gray-600 mb-1">レッスン中</div>
      <div class="text-3xl font-bold text-green-600">${lessonStudents}名</div>
      <div class="text-xs text-gray-500 mt-1">PROプラン・永久会員・在籍プラン・エントリープラン除く</div>
    </div>
    <div class="bg-purple-50 p-4 rounded-lg">
      <div class="text-sm text-gray-600 mb-1">PROプラン</div>
      <div class="text-3xl font-bold text-purple-600">${proStudents}名</div>
      <div class="text-xs text-gray-500 mt-1">アクティブのみ</div>
    </div>
    <div class="bg-gray-50 p-4 rounded-lg col-span-2 md:col-span-1">
      <div class="text-sm text-gray-600 mb-2">セクション別</div>
      <div class="flex flex-wrap gap-2">
        <span class="inline-flex items-center gap-1">
          <span class="inline-block px-2 py-0.5 rounded bg-gray-200 text-gray-700 font-bold text-sm">C</span>
          <span class="text-xl font-bold text-gray-600">${sectionC}</span>
        </span>
        <span class="inline-flex items-center gap-1">
          <span class="inline-block px-2 py-0.5 rounded bg-blue-100 text-blue-700 font-bold text-sm">B</span>
          <span class="text-xl font-bold text-blue-500">${sectionB}</span>
        </span>
        <span class="inline-flex items-center gap-1">
          <span class="inline-block px-2 py-0.5 rounded bg-green-100 text-green-700 font-bold text-sm">A</span>
          <span class="text-xl font-bold text-green-600">${sectionA}</span>
        </span>
        <span class="inline-flex items-center gap-1">
          <span class="inline-block px-2 py-0.5 rounded bg-purple-100 text-purple-700 font-bold text-sm">Pro</span>
          <span class="text-xl font-bold text-purple-600">${sectionPro}</span>
        </span>
      </div>
    </div>
  `;
}

// Render student rows (2-row card layout - no horizontal scroll)
function renderStudentRowsSimple() {
  const filtered = getFilteredStudents();
  
  if (filtered.length === 0) {
    return `
      <div class="px-4 py-8 text-center text-gray-500">
        <i class="fas fa-inbox text-4xl mb-2"></i>
        <p>該当する生徒が見つかりません</p>
      </div>
    `;
  }

  return filtered.map(student => {
    // Use pre-fetched Notion URL from cache (or generate from page ID as fallback)
    const notionUrl = studentDisplayLink(student.notion_url ||
      (!student.customer_link_mode && student.notion_page_id ? `https://www.notion.so/${student.notion_page_id.replace(/-/g, '')}` : null));
    
    // Discord URL from Discord destination spreadsheet
    const discordUrl = studentDisplayLink(student.discord_url);
    const youtubeUrl = studentDisplayLink(formatYouTubeUrl(student.youtube_channel_id));
    const xUrl = studentDisplayLink(formatXUrl(student.x_account_id));
    
    // Result scores (総合のみ)
    const resultOverall = student.result_overall || '-';
    const resultOverallColor = getResultOverallColor(resultOverall);
    
    // Absence count
    const absenceCount = student.absence_count || 0;
    const absenceColorClass = absenceCount > 3 ? 'text-red-600 font-bold' : absenceCount > 0 ? 'text-orange-600' : 'text-gray-600';
    
    // Lesson start date and continued months (minus suspension months)
    const lessonStartDate = student.lesson_start_date ? formatDate(student.lesson_start_date) : '-';
    const suspensionMonths = student.suspension_months || 0;
    const continuedMonths = student.lesson_start_date ? calculateContinuedMonths(student.lesson_start_date, suspensionMonths) : 0;
    
    // Lesson progress status
    const lessonProgress = student.lesson_progress || 0;
    const progressStatus = getLessonProgressStatus(lessonProgress, continuedMonths);
    const rowBgColor = progressStatus.color;
    
    return `
      <!-- Student Card (Compact layout) -->
      <div class="bg-white border border-gray-200 rounded-lg p-2 mb-2 hover:shadow-md transition">
        <!-- Row 1: Basic Info -->
        <div class="grid grid-cols-2 md:grid-cols-7 gap-2 mb-2 pb-2 border-b border-gray-100">
          <!-- Student ID & Name -->
          <div class="col-span-2 md:col-span-2">
            <div class="text-xs text-gray-500">学籍番号 / 生徒名</div>
            <div class="font-semibold text-sm text-gray-900">${studentDisplayText(student.student_id || '-')}</div>
            <div class="text-xs text-gray-700">${studentDisplayText(student.name || '-')}</div>
          </div>
          
          <!-- Status & Contract Plan -->
          <div>
            <div class="text-xs text-gray-500">ステータス</div>
            <div class="text-xs text-gray-700">${studentDisplayText(student.status || '-')}</div>
            <div class="text-xs text-gray-600">${studentDisplayText(student.contract_plan || '-')}</div>
          </div>
          
          <!-- Character Name -->
          <div>
            <div class="text-xs text-gray-500">キャラ名</div>
            <div class="text-xs text-gray-700 truncate" title="${studentDisplayAttribute(student.character_name || '-')}">${studentDisplayText(student.character_name || '-')}</div>
          </div>

          <!-- Text Type -->
          <div>
            <div class="text-xs text-gray-500">テキスト種別</div>
            <div class="mt-0.5">${renderStudentTextTypeBadge(student.text_type)}</div>
          </div>
          
          <!-- Tutor -->
          <div>
            <div class="text-xs text-gray-500">担任Tutor</div>
            <div class="text-xs font-medium text-gray-700">${studentDisplayText(getTutorDisplayName(student.homeroom_tutor))}</div>
          </div>
          
          <!-- Links -->
          <div>
            <div class="text-xs text-gray-500">リンク</div>
            <div class="flex gap-1">
              ${notionUrl ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-blue-600 transition" title="${student.customer_link_mode ? '顧客管理' : 'Notion'}"><i class="fas fa-file-alt text-sm"></i></a>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-sm"></i></span>'}
              ${discordUrl ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-indigo-600 transition" title="Discord"><i class="fab fa-discord text-sm"></i></a>` : '<span class="text-gray-300"><i class="fab fa-discord text-sm"></i></span>'}
              ${youtubeUrl ? `<a href="${youtubeUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-red-600 transition" title="YouTube"><i class="fab fa-youtube text-sm"></i></a>` : '<span class="text-gray-300"><i class="fab fa-youtube text-sm"></i></span>'}
              ${xUrl ? `<a href="${xUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-black transition" title="X"><i class="fab fa-twitter text-sm"></i></a>` : '<span class="text-gray-300"><i class="fab fa-twitter text-sm"></i></span>'}
              ${student.student_id ? `<a href="https://vtuber-school-evaluation.onrender.com/evaluation-detail?studentId=${encodeURIComponent(student.student_id)}&amp;month=${encodeURIComponent(getPreviousMonth())}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-orange-600 transition" title="リザルト"><i class="fas fa-chart-bar text-sm"></i></a>` : '<span class="text-gray-300"><i class="fas fa-chart-bar text-sm"></i></span>'}
              ${student.student_id ? `<button data-student-history-action="vq" data-student-history-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}" class="text-gray-600 hover:text-purple-600 transition" title="VQ診断履歴"><i class="fas fa-clipboard-check text-sm"></i></button>` : '<span class="text-gray-300"><i class="fas fa-clipboard-check text-sm"></i></span>'}
              ${student.student_id ? `<button data-minutes-read-action="open-student" data-minutes-student-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}" data-minutes-student-name="${escapeHtml(student.name||'').replace(/"/g, '&quot;')}" class="text-gray-600 hover:text-teal-600 transition" title="議事録"><i class="fas fa-file-alt text-sm"></i></button>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-sm"></i></span>'}
            </div>
          </div>
        </div>
        
        <!-- Row 2: Stats & Data (Compact) -->
        <div class="grid grid-cols-6 md:grid-cols-10 gap-1 text-center">
          <!-- Lesson Progress -->
          <div class="${rowBgColor} rounded p-1">
            <div class="text-xs text-gray-600">進捗</div>
            <div class="text-xs font-semibold ${getLessonProgressClass(student.lesson_progress)}">
              ${studentDisplayText(student.lesson_progress === 'Proプラン' ? 'Pro' : (student.lesson_progress ? `L${student.lesson_progress}` : '-'))}
            </div>
          </div>
          
          <!-- Section (C/B/A/Pro) -->
          ${(() => {
            const sec = getLessonSection(student.lesson_progress, student.contract_plan === 'PROプラン');
            return `<div class="bg-gray-50 rounded p-1">
              <div class="text-xs text-gray-500">区分</div>
              ${sec ? `<span class="inline-block px-1 py-0.5 rounded text-xs font-bold ${sec.cls}">${sec.label}</span>` : '<span class="text-xs text-gray-300">-</span>'}
            </div>`;
          })()}
          
          <!-- Start Date -->
          <div class="bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">開始</div>
            <div class="text-xs text-gray-700">${studentDisplayText(lessonStartDate)}</div>
          </div>
          
          <!-- Continued Months -->
          <div class="bg-blue-50 rounded p-1">
            <div class="text-xs text-gray-600">継続</div>
            <div class="text-xs font-semibold text-blue-600">${studentDisplayText(continuedMonths)}月</div>
          </div>
          
          <!-- Red List -->
          <div class="bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">
              <i class="fas fa-exclamation-triangle text-red-600 text-xs"></i>
            </div>
            <div class="red-list-loading text-gray-400 text-xs" data-student-id="${studentDisplayAttribute(student.student_id)}">
              <i class="fas fa-spinner fa-spin"></i>
            </div>
            <button data-action-point-trend-student="${studentDisplayAttribute(student.student_id)}" class="text-xs text-blue-600 underline mt-1" title="月別のアクションポイントを確認">推移</button>
          </div>
          
          <!-- PRO Plan Start -->
          <div class="bg-purple-50 rounded p-1">
            <div class="text-xs text-gray-600">PRO</div>
            <input type="month" 
                   value="${studentDisplayAttribute(student.pro_plan_start_date ? formatDateForMonthInput(student.pro_plan_start_date) : '')}"
                   data-student-pro-plan-id="${studentDisplayAttribute(student.student_id)}"
                   class="w-full px-1 py-0.5 border border-purple-300 rounded text-xs text-purple-700 font-semibold focus:ring-1 focus:ring-purple-500"
                   placeholder="-">
          </div>
          
          <!-- PRO Plan Months -->
          <div class="bg-purple-50 rounded p-1">
            <div class="text-xs text-gray-600">PRO月</div>
            <div class="text-xs font-semibold text-purple-700">${studentDisplayText(student.pro_plan_continued_months ? student.pro_plan_continued_months + '月' : '-')}</div>
          </div>
          
          <!-- Result Overall -->
          <div class="bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">評価</div>
            <div class="text-xs font-semibold ${resultOverallColor}">${studentDisplayText(resultOverall)}</div>
          </div>
          
          <!-- Wanami Usage -->
          <div class="bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">わなみ</div>
            <div class="text-xs">
              <span class="wanami-usage-loading text-gray-400" data-student-id="${studentDisplayAttribute(student.student_id)}">...</span>
            </div>
          </div>
          
          <!-- Absence Count -->
          <div class="bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">欠席</div>
            <div class="text-xs font-semibold ${absenceColorClass}">${studentDisplayText(absenceCount)}</div>
          </div>
          
          <!-- Survey Status (hidden) -->
          <div class="hidden bg-gray-50 rounded p-1">
            <div class="text-xs text-gray-600">
              <i class="fas fa-clipboard-check text-blue-600 text-xs"></i>
            </div>
            <div class="survey-stats-loading text-gray-400 text-xs" data-student-id="${studentDisplayAttribute(student.student_id)}">
              <i class="fas fa-spinner fa-spin"></i>
            </div>
          </div>
          
          <!-- Roulette Result (hidden) -->
          <div class="hidden bg-gray-50 rounded p-1 col-span-5 md:col-span-1">
            <div class="text-xs text-gray-600">
              <i class="fas fa-dice text-purple-600 text-xs"></i>
            </div>
            <div class="roulette-result-loading text-gray-400 text-xs" data-student-id="${studentDisplayAttribute(student.student_id)}">
              <i class="fas fa-spinner fa-spin"></i>
            </div>
          </div>
        </div>
      </div>
    `;
  }).join('');
}

function handleStudentProPlanChange(event) {
  const input = event.target?.closest?.('input[data-student-pro-plan-id]');
  if (!input || input.disabled || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
      currentPage !== 'students' || !document.getElementById('content')?.contains(input)) return;
  const studentId = input.dataset.studentProPlanId;
  if (!studentId || !getFilteredStudents().some(student => String(student.student_id) === studentId)) return;
  return updateProPlanStartDate(studentId, input.value, input);
}

document.addEventListener('change', handleStudentProPlanChange);

// ========== Tutors Page ==========

// Render Tutors Page
function renderTutorsPage() {
  destroyTutorNpsChart();
  const content = document.getElementById('content');
  const npsTrend = getTutorNpsTrend(npsByMonth);
  const showOverallMetrics = canViewOverallSatisfactionMetrics();
  const past = isPastTutorMonth(selectedTutorYear, selectedTutorMonth);
  const monthData = satisfactionLessonCompletionByMonth[`${selectedTutorYear}/${selectedTutorMonth}`];
  const historyLabel = {
    'closed-month': '月末に確定した統計を表示',
    'month-end': '過去月の対象生徒数は月末の記録を使用',
    weekly: '月末の記録がないため、保存済みの週次記録を使用',
    sheet: '保存済みの月次シートと週次記録を表示'
  }[monthData?.history?.archivedByName ? 'sheet' : monthData?.history?.source] ?? (monthData?.historyError
    ? '対象生徒数の過去の記録を取得できませんでした'
    : '対象生徒数の過去の記録がありません');
  
  content.innerHTML = `
    ${satisfactionDataCacheError ? `
    <div class="bg-yellow-50 border border-yellow-300 rounded-lg px-4 py-3 mb-4 flex items-center gap-2">
      <i class="fas fa-exclamation-triangle text-yellow-500"></i>
      <span class="text-yellow-800 text-sm">Google Sheets に一時的に接続できないため、満足度データを取得できませんでした。しばらく待ってから「データ更新」を押してください。</span>
      <button onclick="refreshData()" class="ml-auto px-3 py-1 bg-yellow-200 hover:bg-yellow-300 text-yellow-800 text-xs rounded">データ更新</button>
    </div>
    ` : ''}
    <!-- Controls -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="flex gap-4 items-center flex-wrap">
        <!-- Month Navigation for Satisfaction Data -->
        <div class="flex items-center gap-2">
          <label class="text-sm font-medium text-gray-700">
            <i class="fas fa-calendar mr-1"></i>集計表示月:
          </label>
          <button data-tutor-read-action="previous-month" class="px-3 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 transition">
            <i class="fas fa-chevron-left"></i>
          </button>
          <span class="px-4 py-2 bg-gray-100 rounded font-semibold text-center min-w-[120px]">
            ${selectedTutorYear}年${selectedTutorMonth}月
          </span>
          <button data-tutor-read-action="next-month" class="px-3 py-2 bg-blue-600 text-white rounded hover:bg-blue-700 transition">
            <i class="fas fa-chevron-right"></i>
          </button>
        </div>

        <span class="text-xs text-gray-500 bg-blue-50 px-3 py-1.5 rounded-lg">
          <i class="fas fa-info-circle mr-1"></i>
          ${past
            ? historyLabel
            : `レッスン回収率：25日までは対象アクティブ生徒、26日以降は表示月にレッスン実施済みの生徒
              ${showOverallMetrics ? ' ／ 全体回収率：対象アクティブ生徒' : ''}`}
        </span>
        
        <button onclick="refreshData()" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
          <i class="fas fa-sync-alt mr-2"></i>データ更新
        </button>
        
        <button onclick="exportTutorSatisfactionToSheet()" class="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition">
          <i class="fas fa-file-excel mr-2"></i>満足度データをスプレッドシートに書き出し
        </button>

        <button onclick="exportTutorQualityToSheet(this)" class="px-4 py-2 bg-cyan-600 text-white rounded-lg hover:bg-cyan-700 transition">
          <i class="fas fa-clipboard-check mr-2"></i>品質評価をスプレッドシートに書き出し
        </button>
        
        <button onclick="sendStatsReport()" class="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition">
          <i class="fas fa-paper-plane mr-2"></i>日次統計レポート送信
        </button>
        
        ${monthData?.history?.roster ? '' : `
        <!-- 前週スナップショット基準日表示 -->
        <div class="flex items-center gap-2 ml-2">
          <span class="text-xs text-gray-500 bg-gray-100 px-3 py-1.5 rounded-lg">
            <i class="fas fa-history mr-1"></i>
            前週基準日:
            <span class="font-semibold text-gray-700">
              ${(function() {
                const snapDates = Object.values(tutorWeeklySnapshotData).map(s => s.snapshot_date).filter(Boolean);
                if (snapDates.length === 0) return 'データなし';
                const latest = snapDates.sort().pop();
                return new Date(latest).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) + '（日）';
              })()}
            </span>
          </span>
          <button onclick="triggerWeeklySnapshot()" class="text-xs px-2 py-1.5 bg-gray-200 text-gray-600 rounded hover:bg-gray-300 transition" title="今すぐスナップショットを取得">
            <i class="fas fa-camera mr-1"></i>今すぐ取得
          </button>
        </div>
        
        `}
        <!-- Team Filter -->
        <div class="flex items-center gap-2">
          <label class="text-sm font-medium text-gray-700">チーム絞り込み:</label>
          <select 
            id="teamFilter" 
            data-tutor-team-filter
            class="px-3 py-2 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            ${renderTeamFilterOptions()}
          </select>
        </div>
      </div>
    </div>

    <!-- Statistics -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chart-bar mr-2"></i>
        統計情報 <span class="text-sm text-blue-600">(${selectedTutorYear}年${selectedTutorMonth}月)</span>
        ${selectedTeam !== 'all' ? `<span class="text-sm text-blue-600">(${studentDisplayText(selectedTeam)}チーム)</span>` : '<span class="text-sm text-gray-500">(全体)</span>'}
      </h2>
      ${renderTutorStatistics(npsTrend)}
    </div>

    <!-- Tutor List -->
    <div class="bg-white rounded-lg shadow-md p-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chalkboard-teacher mr-2"></i>
        Tutor一覧 <span class="text-sm text-gray-500">${monthData?.history?.roster ? '（月末時点）' : '（アクティブ・Tutor職種のみ）'}</span>
      </h2>
      <p class="mb-3 text-sm text-gray-600">予約率は、担当アクティブ生徒のうち、表示月に2回以上予約した割合です。${past ? '過去月は月末の保存値を表示します。' : ''}</p>
      <div class="overflow-x-auto">
        <table id="tutor-booking-rate-table" class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">従業員ID</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">Tutor名</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">所属チーム</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">担当<br>セクション</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">${monthData?.history?.roster ? '月末の' : '現在の'}<br>アクティブ生徒数</th>
              <th scope="col" class="px-4 py-3 text-center text-xs font-medium text-gray-500 whitespace-nowrap">レッスン<br>予約率</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">生徒数<br>上限</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">残り受入<br>可能数</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">助っ人<br>依頼</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">助っ人<br>受諾</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">リスケ<br>回数</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">レッスン<br>進捗</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">レッスン<br>満足度
                <div class="text-gray-400 font-normal normal-case text-xs">前週▲▼比較</div>
              </th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">レッスン<br>回収率
                <div class="text-gray-400 font-normal normal-case text-xs">前週▲▼比較</div>
              </th>
              ${showOverallMetrics ? '<th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">全体<br>回収率<div class="text-gray-400 font-normal normal-case text-xs">前週▲▼比較</div></th>' : ''}
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">レッスン<br>満足度スコア
                <div class="text-gray-400 font-normal normal-case text-xs">前週▲▼比較</div>
              </th>
              ${showOverallMetrics ? '<th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap">全体<br>満足度スコア<div class="text-gray-400 font-normal normal-case text-xs">前週▲▼比較</div></th>' : ''}
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider whitespace-nowrap" title="表示時点で担当している生徒の月間利用回数">わなみさん</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            ${renderTutorRows()}
          </tbody>
        </table>
      </div>
    </div>
    
    <!-- Monthly Absence Statistics (Leader+ only) -->
    ${currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
    <div class="bg-white rounded-lg shadow-md p-6 mt-6">
      <div class="flex items-center justify-between mb-4">
        <h2 class="text-xl font-bold text-gray-800">
          <i class="fas fa-calendar-times mr-2"></i>月別不参加集計
        </h2>
        <div class="flex items-center gap-3">
          <button data-tutor-read-action="previous-absence" class="px-3 py-1 bg-gray-600 text-white rounded hover:bg-gray-700 transition">
            <i class="fas fa-chevron-left mr-1"></i>前月
          </button>
          <span class="text-lg font-semibold text-gray-800">
            ${selectedStatsYear}年${selectedStatsMonth}月
          </span>
          <button data-tutor-read-action="next-absence" class="px-3 py-1 bg-gray-600 text-white rounded hover:bg-gray-700 transition">
            次月<i class="fas fa-chevron-right ml-1"></i>
          </button>
        </div>
      </div>
      <div id="absence-stats-container" class="overflow-x-auto">
        <div class="text-center py-8 text-gray-500">
          <i class="fas fa-spinner fa-spin text-4xl mb-2"></i>
          <p>統計を読み込んでいます...</p>
        </div>
      </div>
    </div>
    ` : ''}
  `;
  
  renderTutorNpsChart(npsTrend);
  loadTutorBookingRates();

  // Load absence stats for current month (only for leaders and admins)
  if (currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader')) {
    fetchAbsenceStats(selectedStatsYear, selectedStatsMonth);
  }
  
  // Load Wanami usage data for all tutors
  loadWanamiUsageDataForTutors();
}

// Load Wanami usage data for all tutors (sum of their students' usage)
async function loadWanamiUsageDataForTutors() {
  try {
    // Fetch all usage counts in one API call (cached for 24 hours)
    const response = await axios.get('/api/students/wanami-usage-all');
    
    if (!response.data.success) {
      console.error('Failed to load Wanami usage data for tutors');
      return;
    }
    
    const usageCounts = response.data.data.usage_counts;
    
    // Calculate team totals
    const teamTotals = {};
    
    // Update all loading elements for individual tutors
    const loadingElements = document.querySelectorAll('.wanami-usage-tutor');
    
    loadingElements.forEach(element => {
      const tutorNotionName = element.getAttribute('data-tutor-notion-name');
      if (!tutorNotionName) return;
      
      // Find the tutor to get their team
      const tutor = tutors.find(t => t.notion_name === tutorNotionName);
      const teamName = tutor ? (tutor.team || '未所属') : '未所属';
      
      // Find all students of this tutor
      const tutorStudents = getSatisfactionActiveStudents({ notion_name: tutorNotionName });
      
      // Calculate total usage count for this tutor's students
      let totalCount = 0;
      tutorStudents.forEach(student => {
        totalCount += (usageCounts[student.student_id] || 0);
      });
      
      // Update team total
      if (!teamTotals[teamName]) {
        teamTotals[teamName] = 0;
      }
      teamTotals[teamName] += totalCount;
      
      element.textContent = `${totalCount}回`;
      element.classList.remove('text-gray-400');
      element.classList.add('text-blue-600', 'font-semibold');
    });
    
    // Update team statistics
    const teamElements = document.querySelectorAll('.wanami-usage-team');
    teamElements.forEach(element => {
      const teamName = element.getAttribute('data-team-name');
      if (!teamName) return;
      
      const teamTotal = teamTotals[teamName] || 0;
      element.textContent = `${teamTotal}回`;
      element.classList.remove('text-gray-400');
      element.classList.add('text-blue-600', 'font-semibold');
    });
    
    console.log(`[Wanami Tutors] Loaded usage counts for tutors and teams`);
  } catch (error) {
    console.error('Error loading Wanami usage data for tutors:', error);
    
    // Fallback: show '-' for all elements
    const loadingElements = document.querySelectorAll('.wanami-usage-tutor, .wanami-usage-team');
    loadingElements.forEach(element => {
      element.textContent = '-';
      element.classList.remove('text-gray-400');
    });
  }
}

// Render team filter options
function renderTeamFilterOptions() {
  const key = `${selectedTutorYear}/${selectedTutorMonth}`;
  const activeTutors = satisfactionLessonCompletionByMonth[key]?.history?.roster ?? tutors.filter(t =>
    t.status === 'アクティブ' && 
    t.job_type && 
    t.job_type.toLowerCase().includes('tutor')
  );
  
  const teams = [...new Set(activeTutors.map(t => t.team || '未所属'))].sort();
  
  return `
    <option value="all" ${selectedTeam === 'all' ? 'selected' : ''}>全体</option>
    ${teams.map(team => `
      <option value="${studentDisplayAttribute(team)}" ${selectedTeam === team ? 'selected' : ''}>${studentDisplayText(team)}</option>
    `).join('')}
  `;
}

// Handle team filter change
// Change tutor satisfaction stats month
async function changeTutorStatsMonth(delta) {
  if (!sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'tutors' || !document.getElementById('content') || ![-1, 1].includes(delta)) return;
  selectedTutorMonth += delta;
  if (selectedTutorMonth < 1) { selectedTutorMonth = 12; selectedTutorYear--; }
  else if (selectedTutorMonth > 12) { selectedTutorMonth = 1; selectedTutorYear++; }
  const current = beginTutorMonthRead('navigation');
  if (!current) return;
  if ((await loadTutorMonthlyStats()) === false || !current()) return;
  if ((await loadTutorWeeklySnapshot()) === false || !current()) return;
  await loadSatisfactionLessonCompletion(selectedTutorYear, selectedTutorMonth, true);
  if (current()) renderTutorsPage();
}

function handleTeamFilterChange(team) {
  selectedTeam = team;
  renderTutorsPage();
}

const tutorBookingRateDetails = new WeakMap();
const tutorBookingRateFormat = new Intl.NumberFormat('ja-JP', { style: 'percent', maximumFractionDigits: 1 });

function renderTutorBookingRate(cell, { total, unreserved }, details) {
  if (total === 0) {
    cell.textContent = '対象なし';
    return;
  }
  const booked = total - unreserved.length;
  cell.innerHTML = `
    <button type="button" data-tutor-read-action="booking-rate" aria-haspopup="dialog"
            class="rounded px-2 py-1 text-blue-700 hover:bg-blue-50 hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600">
      <span class="block font-semibold tabular-nums">${tutorBookingRateFormat.format(booked / total)}</span>
      <span class="block text-xs text-gray-600">${booked} / ${total}名</span>
      <span class="sr-only">予約が2回未満の一覧を表示</span>
    </button>`;
  tutorBookingRateDetails.set(cell.firstElementChild, { ...details, unreserved });
}

async function loadTutorBookingRates() {
  const table = document.getElementById('tutor-booking-rate-table');
  if (!table || currentPage !== 'tutors') return;
  const cells = [...table.querySelectorAll('[data-tutor-booking-id]')];
  if (!cells.length) return;
  const current = beginTutorMonthRead('booking-rate');
  if (!current) return;
  const year = selectedTutorYear, month = selectedTutorMonth;
  const isCurrent = () => current() && document.getElementById('tutor-booking-rate-table') === table;

  if (isPastTutorMonth(year, month)) {
    const monthData = satisfactionLessonCompletionByMonth[`${year}/${month}`];
    const history = monthData?.history;
    const archivedTutors = new Map((history?.roster ?? []).map(tutor => [String(tutor.employee_id), tutor]));
    for (const cell of cells) {
      const id = cell.dataset.tutorBookingId;
      const tutor = archivedTutors.get(id);
      const booking = tutor && Object.hasOwn(history.byTutor, id) ? history.byTutor[id].booking : null;
      if (booking) renderTutorBookingRate(cell, booking, { tutor, year, month, isCurrent });
      else cell.textContent = monthData?.historyError ? '取得失敗' : '未保存';
    }
    return;
  }

  try {
    const { data } = await axios.get(`${API_BASE}/api/lessons/stats/${year}/${month}`);
    if (!isCurrent()) return;
    if (!data.success || !Array.isArray(data.data)) throw new Error('予約データを取得できませんでした');
    const bookings = new Map(data.data.map(row => {
      const count = Number(row.lesson_count);
      if (!Number.isSafeInteger(count) || count < 0) throw new Error('予約回数が無効です');
      return [row.student_id, count];
    }));
    const tutorsById = new Map(tutors.map(tutor => [String(tutor.employee_id), tutor]));

    for (const cell of cells) {
      const tutor = tutorsById.get(cell.dataset.tutorBookingId);
      const assigned = tutor?.notion_name ? getSatisfactionActiveStudents(tutor) : [];
      const unreserved = assigned.flatMap(student => {
        const count = bookings.get(student.student_id) ?? 0;
        return count < 2 ? [{ name: student.name || student.student_id, count }] : [];
      });
      renderTutorBookingRate(cell, { total: assigned.length, unreserved }, { tutor, year, month, isCurrent });
    }
  } catch {
    if (!isCurrent()) return;
    cells.forEach(cell => { cell.textContent = '取得失敗'; });
  }
}

function showTutorBookingRateDetails(button) {
  const details = tutorBookingRateDetails.get(button);
  if (!details?.isCurrent()) return;
  const { tutor, year, month, unreserved } = details;
  const rows = [...unreserved].sort((a, b) => a.count - b.count || a.name.localeCompare(b.name, 'ja'));
  const dialog = document.createElement('dialog');
  dialog.setAttribute('aria-labelledby', 'tutor-booking-rate-title');
  dialog.className = 'w-11/12 max-w-lg rounded-lg bg-white p-0 text-gray-900 shadow-xl backdrop:bg-gray-900/50';
  dialog.innerHTML = `
    <div class="p-5">
      <h2 id="tutor-booking-rate-title" class="text-lg font-bold">${studentDisplayText(tutor.tutor_name || tutor.notion_name)}</h2>
      <p class="mt-1 text-sm text-gray-600">${year}年${month}月に予約が2回未満の生徒様（${rows.length}名）</p>
      ${rows.length ? `<div class="mt-4 max-h-[50vh] overflow-y-auto">
        <table class="w-full text-sm">
          <thead class="sticky top-0 bg-gray-50">
            <tr><th scope="col" class="px-3 py-2 text-left">生徒名</th><th scope="col" class="px-3 py-2 text-right">予約回数</th></tr>
          </thead>
          <tbody class="divide-y divide-gray-200">
            ${rows.map(row => `<tr><td class="px-3 py-2">${studentDisplayText(row.name)}</td><td class="px-3 py-2 text-right tabular-nums">${row.count}回</td></tr>`).join('')}
          </tbody>
        </table>
      </div>` : '<p class="mt-4 text-sm text-gray-600">予約が2回未満の生徒様はいません。</p>'}
      <form method="dialog" class="mt-5 flex justify-end">
        <button autofocus class="rounded border border-gray-300 px-4 py-2 text-sm hover:bg-gray-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-blue-600">閉じる</button>
      </form>
    </div>`;
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.getElementById('content').append(dialog);
  dialog.showModal();
}

function getTutorNpsTrend(monthlyNps) {
  const months = new Map();
  for (const [key, result] of Object.entries(monthlyNps)) {
    if (!/^\d{4}\/(?:[1-9]|1[0-2])$/.test(key) || !Number.isFinite(result?.score)) continue;
    const [year, month] = key.split('/').map(Number);
    months.set(year * 12 + month - 1, result);
  }
  if (!months.size) return [];

  const firstMonth = Math.min(...months.keys());
  const lastMonth = Math.max(...months.keys());
  const trend = [];
  for (let index = firstMonth; index <= lastMonth; index++) {
    const year = Math.floor(index / 12);
    const month = index % 12 + 1;
    const result = months.get(index);
    trend.push({
      label: `${year}/${String(month).padStart(2, '0')}`,
      score: result?.score ?? null,
      count: result?.count ?? 0
    });
  }
  return trend;
}

function destroyTutorNpsChart() {
  tutorNpsChart?.destroy();
  tutorNpsChart = null;
}

function renderTutorNpsChart(trend) {
  const canvas = document.getElementById('tutor-nps-trend');
  if (!canvas) return;

  const description = trend.map(({ label, score, count }) =>
    `${label} ${score === null ? '有効回答なし' : `NPS ${score.toFixed(1)}（有効回答 ${count}件）`}`
  ).join('、');
  canvas.setAttribute('aria-label', `月別NPSの推移。${description}`);
  tutorNpsChart = new Chart(canvas, {
    type: 'line',
    data: {
      labels: trend.map(month => month.label),
      datasets: [{
        label: 'NPS',
        data: trend.map(month => month.score),
        borderColor: '#0f766e',
        backgroundColor: '#0f766e',
        pointRadius: 4,
        spanGaps: false
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        x: { offset: true, ticks: { maxRotation: 0 } },
        y: { min: -100, max: 100, ticks: { stepSize: 50 } }
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            label: ({ parsed }) => `NPS ${parsed.y.toFixed(1)}`,
            afterLabel: ({ dataIndex }) => `有効回答 ${trend[dataIndex].count}件`
          }
        }
      }
    }
  });
}

// Render tutor statistics
function renderTutorStatistics(npsTrend = []) {
  const showOverallMetrics = canViewOverallSatisfactionMetrics();
  // Always use all active tutors for statistics (no filter applied)
  const allActiveTutors = tutors.filter(t => 
    t.status === 'アクティブ' && 
    t.job_type && 
    t.job_type.toLowerCase().includes('tutor')
  );
  
  const selectedYearMonth = `${selectedTutorYear}/${selectedTutorMonth}`;
  const archivedStatistics = satisfactionLessonCompletionByMonth[selectedYearMonth]?.history?.statistics;
  const overallNps = npsByMonth[selectedYearMonth];
  const savedOverall = archivedStatistics?.overall;
  const sheetOverall = satisfactionLessonCompletionByMonth[selectedYearMonth]?.history?.archivedByName?.['全体'];
  
  const formatStudentCount = count => count === null ? '—' : `${count}名`;

  // Get unique teams
  const uniqueTeams = archivedStatistics
    ? Object.keys(archivedStatistics.teams).sort()
    : [...new Set(allActiveTutors.map(t => t.team || '未所属'))].sort();
  
  // 全体担当セクション別人数集計（Tutor数 + アクティブ生徒数）
  const overallSectionCounts = savedOverall?.sectionCounts ?? { Pro: 0, A: 0, B: 0, C: 0, unset: 0 };
  const overallSectionStudents = savedOverall?.sectionStudents ?? { Pro: 0, A: 0, B: 0, C: 0, unset: 0 };
  if (!savedOverall) allActiveTutors.forEach(t => {
    const s = t.responsible_section;
    const key = (s === 'Pro' || s === 'A' || s === 'B' || s === 'C') ? s : 'unset';
    overallSectionCounts[key]++;
    const studentCount = getOverallSatisfactionDenominator(t, selectedTutorYear, selectedTutorMonth);
    overallSectionStudents[key] = overallSectionStudents[key] === null || studentCount === null
      ? null : overallSectionStudents[key] + studentCount;
  });

  // Calculate overall statistics
  let overallSatisfaction = 0;
  let overallLessonTotalAnswers = 0;
  let overallLessonTotalStudents = 0;
  let overallLessonScoreSum = 0;
  let overallLessonValidCount = 0;
  let overallAllTotalAnswers = 0;
  let overallAllTotalStudents = 0;
  let overallAllScoreSum = 0;
  let overallAllValidCount = 0;
  let overallValidCount = 0;

  if (!savedOverall) allActiveTutors.forEach(tutor => {
    // Skip きょうへい先生 from satisfaction statistics
    if (tutor.tutor_name === 'きょうへい先生') {
      return;
    }
    
    const currentMonthData = getTutorSatisfactionData(tutor, false)[selectedYearMonth];

    const lessonStudentCountStats = getSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);
    const allStudentCountStats = getOverallSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);

    if (currentMonthData?.average != null && (lessonStudentCountStats > 0 || allStudentCountStats > 0)) {
      const satisfactionValue = currentMonthData.average * 10;
      const satisfactionCount = currentMonthData.count;

      overallSatisfaction += satisfactionValue;
      overallValidCount++;

      if (lessonStudentCountStats > 0) {
        const rate = satisfactionCount / lessonStudentCountStats * 100;
        overallLessonTotalAnswers += satisfactionCount;
        overallLessonTotalStudents += lessonStudentCountStats;
        overallLessonScoreSum += satisfactionValue * rate / 100;
        overallLessonValidCount++;
      }
      if (allStudentCountStats > 0) {
        const rate = satisfactionCount / allStudentCountStats * 100;
        overallAllTotalAnswers += satisfactionCount;
        overallAllTotalStudents += allStudentCountStats;
        overallAllScoreSum += satisfactionValue * rate / 100;
        overallAllValidCount++;
      }
    }
  });
  
  const overallAvgSatisfaction = savedOverall?.satisfaction ?? (overallValidCount > 0 ? (overallSatisfaction / overallValidCount).toFixed(2) : '-');
  const overallLessonCollectionRate = savedOverall?.lessonCollectionRate ?? sheetOverall?.lessonCollectionRate?.toFixed(2) ?? (overallLessonTotalStudents > 0
    ? (overallLessonTotalAnswers / overallLessonTotalStudents * 100).toFixed(2) : '-');
  const overallAllCollectionRate = savedOverall?.allCollectionRate ?? (overallAllTotalStudents > 0
    ? (overallAllTotalAnswers / overallAllTotalStudents * 100).toFixed(2) : '-');
  const overallLessonSatisfactionScore = savedOverall?.lessonSatisfactionScore ?? sheetOverall?.lessonSatisfactionScore?.toFixed(2) ?? (overallLessonValidCount > 0
    ? (overallLessonScoreSum / overallLessonValidCount).toFixed(2) : '-');
  const overallAllSatisfactionScore = savedOverall?.allSatisfactionScore ?? (overallAllValidCount > 0
    ? (overallAllScoreSum / overallAllValidCount).toFixed(2) : '-');
  
  // Color coding for overall
  const overallSatisfactionColor = overallAvgSatisfaction !== '-' && parseFloat(overallAvgSatisfaction) < 80 ? 'text-red-600' : 'text-purple-600';
  const overallLessonCollectionRateColor = overallLessonCollectionRate !== '-' && parseFloat(overallLessonCollectionRate) < 50 ? 'text-red-600' : 'text-green-600';
  const overallAllCollectionRateColor = overallAllCollectionRate !== '-' && parseFloat(overallAllCollectionRate) < 50 ? 'text-red-600' : 'text-green-600';
  const overallLessonSatisfactionScoreColor = overallLessonSatisfactionScore !== '-' && parseFloat(overallLessonSatisfactionScore) < 60 ? 'text-red-600' : 'text-indigo-600';
  const overallAllSatisfactionScoreColor = overallAllSatisfactionScore !== '-' && parseFloat(overallAllSatisfactionScore) < 60 ? 'text-red-600' : 'text-indigo-600';
  
  // Calculate team-specific statistics
  const teamStats = archivedStatistics?.teams ?? Object.create(null);
  if (!archivedStatistics) uniqueTeams.forEach(team => {
    const teamTutors = allActiveTutors.filter(t => (t.team || '未所属') === team);
    // チーム別担当セクション人数集計（Tutor数 + アクティブ生徒数）
    const teamSectionCounts   = { Pro: 0, A: 0, B: 0, C: 0 };
    const teamSectionStudents = { Pro: 0, A: 0, B: 0, C: 0 };
    teamTutors.forEach(t => {
      const s = t.responsible_section;
      if (['Pro', 'A', 'B', 'C'].includes(s)) {
        teamSectionCounts[s]++;
        const studentCount = getOverallSatisfactionDenominator(t, selectedTutorYear, selectedTutorMonth);
        teamSectionStudents[s] = teamSectionStudents[s] === null || studentCount === null
          ? null : teamSectionStudents[s] + studentCount;
      }
    });
    let teamSatisfaction = 0;
    let teamLessonTotalAnswers = 0;
    let teamLessonTotalStudents = 0;
    let teamLessonSatisfactionScore = 0;
    let teamLessonValidCount = 0;
    let teamAllTotalAnswers = 0;
    let teamAllTotalStudents = 0;
    let teamAllSatisfactionScore = 0;
    let teamAllValidCount = 0;
    let teamValidCount = 0;
    
    teamTutors.forEach(tutor => {
      // Skip きょうへい先生 from team satisfaction statistics
      if (tutor.tutor_name === 'きょうへい先生') {
        return;
      }
      
      const currentMonthData = getTutorSatisfactionData(tutor, false)[selectedYearMonth];

      const lessonStudentCountTeam = getSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);
      const allStudentCountTeam = getOverallSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);
      
      if (currentMonthData?.average != null && (lessonStudentCountTeam > 0 || allStudentCountTeam > 0)) {
        const satisfactionValue = currentMonthData.average * 10;
        const satisfactionCount = currentMonthData.count;
        
        teamSatisfaction += satisfactionValue;
        teamValidCount++;

        if (lessonStudentCountTeam > 0) {
          const rate = satisfactionCount / lessonStudentCountTeam * 100;
          teamLessonTotalAnswers += satisfactionCount;
          teamLessonTotalStudents += lessonStudentCountTeam;
          teamLessonSatisfactionScore += satisfactionValue * rate / 100;
          teamLessonValidCount++;
        }
        if (allStudentCountTeam > 0) {
          const rate = satisfactionCount / allStudentCountTeam * 100;
          teamAllTotalAnswers += satisfactionCount;
          teamAllTotalStudents += allStudentCountTeam;
          teamAllSatisfactionScore += satisfactionValue * rate / 100;
          teamAllValidCount++;
        }
      }
    });
    
    teamStats[team] = {
      tutorCount: teamTutors.length,
      sectionCounts: teamSectionCounts,
      sectionStudents: teamSectionStudents,
      satisfaction: teamValidCount > 0 ? (teamSatisfaction / teamValidCount).toFixed(2) : '-',
      lessonCollectionRate: teamLessonTotalStudents > 0 ? (teamLessonTotalAnswers / teamLessonTotalStudents * 100).toFixed(2) : '-',
      allCollectionRate: teamAllTotalStudents > 0 ? (teamAllTotalAnswers / teamAllTotalStudents * 100).toFixed(2) : '-',
      lessonSatisfactionScore: teamLessonValidCount > 0 ? (teamLessonSatisfactionScore / teamLessonValidCount).toFixed(2) : '-',
      allSatisfactionScore: teamAllValidCount > 0 ? (teamAllSatisfactionScore / teamAllValidCount).toFixed(2) : '-',
      wanamiUsage: 0  // Will be populated later from API
    };
  });
  
  return `
    <!-- Overall Statistics -->
    <div class="mb-6">
      <h3 class="text-lg font-semibold text-gray-800 mb-3">
        <i class="fas fa-globe mr-2"></i>全体統計
      </h3>
      <div class="grid grid-cols-2 md:grid-cols-3 ${showOverallMetrics ? 'xl:grid-cols-8' : 'xl:grid-cols-6'} gap-4">
        <div class="bg-blue-50 p-4 rounded-lg border-2 border-blue-200">
          <div class="text-sm text-gray-600 mb-1">アクティブTutor数</div>
          <div class="text-3xl font-bold text-blue-600">${savedOverall?.tutorCount ?? allActiveTutors.length}名</div>
        </div>
        <div class="bg-orange-50 p-4 rounded-lg border-2 border-orange-200">
          <div class="text-sm text-gray-600 mb-1">担当セクション</div>
          <div class="flex flex-col gap-1 mt-1">
            <div class="flex flex-wrap gap-1">
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-purple-100 text-purple-800">Pro:${overallSectionCounts.Pro}名</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-red-100 text-red-800">A:${overallSectionCounts.A}名</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-yellow-100 text-yellow-800">B:${overallSectionCounts.B}名</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-green-100 text-green-800">C:${overallSectionCounts.C}名</span>
              ${overallSectionCounts.unset > 0 ? `<span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-bold bg-gray-100 text-gray-600">未:${overallSectionCounts.unset}名</span>` : ''}
            </div>
            <div class="text-xs text-gray-500 mt-0.5">生徒数</div>
            <div class="flex flex-wrap gap-1">
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-purple-50 text-purple-700">Pro:${formatStudentCount(overallSectionStudents.Pro)}</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-red-50 text-red-700">A:${formatStudentCount(overallSectionStudents.A)}</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-yellow-50 text-yellow-700">B:${formatStudentCount(overallSectionStudents.B)}</span>
              <span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-green-50 text-green-700">C:${formatStudentCount(overallSectionStudents.C)}</span>
              ${overallSectionCounts.unset > 0 ? `<span class="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-gray-50 text-gray-500">未:${formatStudentCount(overallSectionStudents.unset)}</span>` : ''}
            </div>
          </div>
        </div>
        <div class="bg-green-50 p-4 rounded-lg border-2 border-green-200">
          <div class="text-sm text-gray-600 mb-1">所属チーム数</div>
          <div class="text-3xl font-bold text-green-600">${uniqueTeams.length}チーム</div>
        </div>
        <div class="bg-purple-50 p-4 rounded-lg border-2 border-purple-200">
          <div class="text-sm text-gray-600 mb-1">満足度平均</div>
          <div class="text-3xl font-bold ${overallSatisfactionColor}">${overallAvgSatisfaction}</div>
        </div>
        <div class="bg-teal-50 p-4 rounded-lg border-2 border-teal-200">
          <div class="text-sm text-gray-600 mb-1">WannaV推奨度（NPS）</div>
          <div class="text-3xl font-bold text-teal-700">${overallNps?.score.toFixed(1) ?? '—'}</div>
          <div class="text-xs text-gray-500 mt-1">${overallNps ? `有効回答 ${overallNps.count}件` : '有効回答なし'}</div>
        </div>
        <div class="bg-green-50 p-4 rounded-lg border-2 border-green-200">
          <div class="text-sm text-gray-600 mb-1">レッスン回収率</div>
          <div class="text-3xl font-bold ${overallLessonCollectionRateColor}">${overallLessonCollectionRate}${overallLessonCollectionRate !== '-' ? '%' : ''}</div>
        </div>
        ${showOverallMetrics ? `
        <div class="bg-emerald-50 p-4 rounded-lg border-2 border-emerald-200">
          <div class="text-sm text-gray-600 mb-1">全体回収率</div>
          <div class="text-3xl font-bold ${overallAllCollectionRateColor}">${overallAllCollectionRate}${overallAllCollectionRate !== '-' ? '%' : ''}</div>
        </div>` : ''}
        <div class="bg-indigo-50 p-4 rounded-lg border-2 border-indigo-200">
          <div class="text-sm text-gray-600 mb-1">レッスン満足度スコア平均</div>
          <div class="text-3xl font-bold ${overallLessonSatisfactionScoreColor}">${overallLessonSatisfactionScore}</div>
        </div>
        ${showOverallMetrics ? `
        <div class="bg-violet-50 p-4 rounded-lg border-2 border-violet-200">
          <div class="text-sm text-gray-600 mb-1">全体満足度スコア平均</div>
          <div class="text-3xl font-bold ${overallAllSatisfactionScoreColor}">${overallAllSatisfactionScore}</div>
        </div>` : ''}
      </div>
      <div class="mt-4 rounded-lg border border-gray-200 p-4">
        <h4 class="mb-3 font-semibold text-gray-800">月別NPSの推移</h4>
        ${npsTrend.length && typeof Chart === 'function'
          ? '<div class="relative h-56 sm:h-64"><canvas id="tutor-nps-trend" role="img"></canvas></div>'
          : `<p class="text-sm text-gray-500">${npsTrend.length ? 'グラフを読み込めませんでした' : '月別NPSのデータがありません'}</p>`}
      </div>
    </div>
    
    <!-- Team-by-Team Statistics -->
    <div>
      <h3 class="text-lg font-semibold text-gray-800 mb-3">
        <i class="fas fa-users mr-2"></i>チーム別統計
      </h3>
      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-gray-200 border border-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">チーム名</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">Tutor数</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">担当セクション</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">満足度平均</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン回収率</th>
              ${showOverallMetrics ? '<th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">全体回収率</th>' : ''}
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン満足度スコア平均</th>
              ${showOverallMetrics ? '<th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">全体満足度スコア平均</th>' : ''}
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider" title="表示時点で担当している生徒の月間利用回数">わなみさん合計</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            ${uniqueTeams
              .filter(team => {
                const stats = teamStats[team];
                // TUTOR数が0名のチームは非表示
                return stats.tutorCount > 0;
              })
              .map(team => {
              const stats = teamStats[team];
              const satisfactionColor = stats.satisfaction !== '-' && parseFloat(stats.satisfaction) < 80 ? 'text-red-600' : 'text-purple-600';
              const lessonCollectionRateColor = stats.lessonCollectionRate !== '-' && parseFloat(stats.lessonCollectionRate) < 50 ? 'text-red-600' : 'text-green-600';
              const allCollectionRateColor = stats.allCollectionRate !== '-' && parseFloat(stats.allCollectionRate) < 50 ? 'text-red-600' : 'text-green-600';
              const lessonSatisfactionScoreColor = stats.lessonSatisfactionScore !== '-' && parseFloat(stats.lessonSatisfactionScore) < 60 ? 'text-red-600' : 'text-indigo-600';
              const allSatisfactionScoreColor = stats.allSatisfactionScore !== '-' && parseFloat(stats.allSatisfactionScore) < 60 ? 'text-red-600' : 'text-indigo-600';
              
              return `
                <tr class="hover:bg-gray-50">
                  <td class="px-4 py-3 whitespace-nowrap text-sm font-semibold text-gray-900">${escapeHtml(team)}</td>
                  <td class="px-4 py-3 whitespace-nowrap text-sm text-center text-blue-600 font-semibold">${stats.tutorCount}名</td>
                  <td class="px-4 py-3 text-sm text-center">
                    ${(stats.sectionCounts.Pro + stats.sectionCounts.A + stats.sectionCounts.B + stats.sectionCounts.C) === 0
                      ? '<span class="text-gray-400 text-xs">-</span>'
                      : `<div class="flex flex-col gap-0.5 items-center">
                          <div class="flex flex-wrap gap-1 justify-center">
                            ${stats.sectionCounts.Pro > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold bg-purple-100 text-purple-800">Pro:${stats.sectionCounts.Pro}名</span>` : ''}
                            ${stats.sectionCounts.A > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold bg-red-100 text-red-800">A:${stats.sectionCounts.A}名</span>` : ''}
                            ${stats.sectionCounts.B > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold bg-yellow-100 text-yellow-800">B:${stats.sectionCounts.B}名</span>` : ''}
                            ${stats.sectionCounts.C > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-bold bg-green-100 text-green-800">C:${stats.sectionCounts.C}名</span>` : ''}
                          </div>
                          <div class="text-xs text-gray-400">生徒数</div>
                          <div class="flex flex-wrap gap-1 justify-center">
                            ${stats.sectionCounts.Pro > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-semibold bg-purple-50 text-purple-700">Pro:${formatStudentCount(stats.sectionStudents.Pro)}</span>` : ''}
                            ${stats.sectionCounts.A > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-semibold bg-red-50 text-red-700">A:${formatStudentCount(stats.sectionStudents.A)}</span>` : ''}
                            ${stats.sectionCounts.B > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-semibold bg-yellow-50 text-yellow-700">B:${formatStudentCount(stats.sectionStudents.B)}</span>` : ''}
                            ${stats.sectionCounts.C > 0 ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded text-xs font-semibold bg-green-50 text-green-700">C:${formatStudentCount(stats.sectionStudents.C)}</span>` : ''}
                          </div>
                        </div>`
                    }
                  </td>
                  <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-bold ${satisfactionColor}">${stats.satisfaction}</td>
                  <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-bold ${lessonCollectionRateColor}">${stats.lessonCollectionRate}${stats.lessonCollectionRate !== '-' ? '%' : ''}</td>
                  ${showOverallMetrics ? `<td class="px-4 py-3 whitespace-nowrap text-sm text-center font-bold ${allCollectionRateColor}">${stats.allCollectionRate}${stats.allCollectionRate !== '-' ? '%' : ''}</td>` : ''}
                  <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-bold ${lessonSatisfactionScoreColor}">${stats.lessonSatisfactionScore}</td>
                  ${showOverallMetrics ? `<td class="px-4 py-3 whitespace-nowrap text-sm text-center font-bold ${allSatisfactionScoreColor}">${stats.allSatisfactionScore}</td>` : ''}
                  <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold text-blue-600">
                    ${savedOverall ? (stats.wanamiUsage == null ? '—' : `${stats.wanamiUsage}回`)
                      : `<span class="wanami-usage-team text-gray-400" data-team-name="${studentDisplayAttribute(team)}">...</span>`}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// Render tutor rows
function renderTutorRows() {
  const showOverallMetrics = canViewOverallSatisfactionMetrics();
  const selectedYearMonth = `${selectedTutorYear}/${selectedTutorMonth}`;
  const history = satisfactionLessonCompletionByMonth[selectedYearMonth]?.history;
  const archivedRoster = history?.roster;
  const monthActivity = history?.activity ?? tutorMonthlyStats;
  // The saved roster also includes tutors who have since left or changed teams.
  let filteredTutors = archivedRoster ?? tutors.filter(t =>
    t.status === 'アクティブ' && 
    t.job_type && 
    t.job_type.toLowerCase().includes('tutor')
  );
  
  // Apply team filter
  if (selectedTeam !== 'all') {
    filteredTutors = filteredTutors.filter(t => (t.team || '未所属') === selectedTeam);
  }
  
  if (filteredTutors.length === 0) {
    return `
      <tr>
        <td colspan="${showOverallMetrics ? 18 : 16}" class="px-4 py-8 text-center text-gray-500">
          <i class="fas fa-inbox text-4xl mb-2"></i>
          <p>アクティブなTutorが見つかりません</p>
        </td>
      </tr>
    `;
  }

  return filteredTutors.map(tutor => {
    
    // Calculate active student count for this tutor
    // IMPORTANT: Matching by tutor.notion_name (Notion名で照合)
    // homeroom_tutor field in students contains Notion名 (e.g., "Satomi", "Macky")
    // Count only students with status='アクティブ'
    // Use the same population as the booking rate.
    const activeStudentCount = archivedRoster
      ? history.byTutor[tutor.employee_id].overall : getSatisfactionActiveStudents(tutor).length;
    
    // Remaining capacity
    let remainingCapacity = '-';
    if (tutor.student_capacity && !isNaN(tutor.student_capacity)) {
      const remaining = tutor.student_capacity - activeStudentCount;
      remainingCapacity = remaining;
      
      // Color code based on remaining capacity
      if (remaining <= 0) {
        remainingCapacity = `<span class="text-red-600 font-bold">${remaining}</span>`;
      } else if (remaining <= 2) {
        remainingCapacity = `<span class="text-orange-600 font-semibold">${remaining}</span>`;
      } else {
        remainingCapacity = `<span class="text-green-600">${remaining}</span>`;
      }
    }
    
    // Check if this is きょうへい先生 (hide satisfaction data)
    const isKyoheiSensei = tutor.tutor_name === 'きょうへい先生';
    
    // Get satisfaction data for this tutor
    const tutorSatisfactionData = getTutorSatisfactionData(tutor);
    const currentMonthData = tutorSatisfactionData[selectedYearMonth];
    
    // ── 前週スナップショット取得 ────────────────────────────────────
    const prevSnap = archivedRoster ? null : tutorWeeklySnapshotData[tutor.notion_name] || null;

    // 表示月に対応する対象生徒数を回収率の分母にする。
    const lessonStudentCount = getSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);
    const overallStudentCount = getOverallSatisfactionDenominator(tutor, selectedTutorYear, selectedTutorMonth);

    // レッスン満足度 (平均 × 10、100がMAX、小数第2位まで)
    let satisfactionAverage = '-';
    let satisfactionValue = 0;
    let satisfactionColor = 'text-purple-600'; // デフォルト色
    if (!isKyoheiSensei && currentMonthData?.average != null) {
      satisfactionValue = currentMonthData.average * 10; // 0-10 → 0-100
      satisfactionAverage = satisfactionValue.toFixed(2);
      // 80未満は赤文字
      if (satisfactionValue < 80) {
        satisfactionColor = 'text-red-600';
      }
    }
    const satisfactionCount = currentMonthData ? currentMonthData.count : 0;
    
    // 回収率 (表示月の満足度件数 / 表示月の対象生徒数 × 100)
    let collectionRate = '-';
    let collectionRateValue = 0;
    let collectionRateColor = 'text-green-600'; // デフォルト色
    if (!isKyoheiSensei && Object.hasOwn(currentMonthData ?? {}, 'lessonCollectionRate')) {
      collectionRateValue = currentMonthData.lessonCollectionRate ?? 0;
      if (currentMonthData.lessonCollectionRate !== null) {
        collectionRate = `${collectionRateValue.toFixed(2)}%`;
        if (collectionRateValue < 50) collectionRateColor = 'text-red-600';
      }
    } else if (!isKyoheiSensei && lessonStudentCount > 0 && satisfactionCount > 0) {
      collectionRateValue = (satisfactionCount / lessonStudentCount * 100);
      collectionRate = `${collectionRateValue.toFixed(2)}%`;
      // 50未満は赤文字
      if (collectionRateValue < 50) {
        collectionRateColor = 'text-red-600';
      }
    } else if (!isKyoheiSensei && lessonStudentCount > 0 && satisfactionCount === 0) {
      collectionRate = '0.00%';
      collectionRateColor = 'text-red-600'; // 0%は赤文字
    }
    
    // 満足度スコア (レッスン満足度 × 回収率(数値) / 100)
    // 例: 満足度99.63, 回収率25% → 99.63 × 25 / 100 = 24.9075 → 24.91
    let satisfactionScore = '-';
    let satisfactionScoreValue = 0;
    let satisfactionScoreColor = 'text-indigo-600'; // デフォルト色
    if (!isKyoheiSensei && Object.hasOwn(currentMonthData ?? {}, 'lessonSatisfactionScore')) {
      if (currentMonthData.lessonSatisfactionScore !== null) {
        satisfactionScoreValue = currentMonthData.lessonSatisfactionScore;
        satisfactionScore = satisfactionScoreValue.toFixed(2);
        if (satisfactionScoreValue < 60) satisfactionScoreColor = 'text-red-600';
      }
    } else if (!isKyoheiSensei && satisfactionValue > 0 && collectionRateValue > 0) {
      satisfactionScoreValue = satisfactionValue * collectionRateValue / 100;
      satisfactionScore = satisfactionScoreValue.toFixed(2); // 小数第2位まで
      // 60未満は赤文字
      if (satisfactionScoreValue < 60) {
        satisfactionScoreColor = 'text-red-600';
      }
    }

    let overallCollectionRate = '-';
    let overallCollectionRateValue = 0;
    let overallCollectionRateColor = 'text-green-600';
    const storedAllRate = currentMonthData?.allCollectionRate;
    const allRate = storedAllRate !== undefined ? storedAllRate
      : overallStudentCount > 0 ? satisfactionCount / overallStudentCount * 100 : null;
    if (!isKyoheiSensei && allRate !== null) {
      overallCollectionRateValue = allRate;
      overallCollectionRate = `${allRate.toFixed(2)}%`;
      if (allRate < 50) overallCollectionRateColor = 'text-red-600';
    }

    let overallSatisfactionScore = '-';
    let overallSatisfactionScoreColor = 'text-indigo-600';
    const storedAllScore = currentMonthData?.allSatisfactionScore;
    const overallSatisfactionScoreValue = storedAllScore !== undefined ? storedAllScore
      : satisfactionValue > 0 && overallCollectionRateValue > 0 ? satisfactionValue * overallCollectionRateValue / 100 : null;
    if (!isKyoheiSensei && overallSatisfactionScoreValue !== null) {
      overallSatisfactionScore = overallSatisfactionScoreValue.toFixed(2);
      if (overallSatisfactionScoreValue < 60) overallSatisfactionScoreColor = 'text-red-600';
    }
    
    // 満足度ボタン (表示月にデータがある場合のみ表示、きょうへい先生は非表示)
    const satisfactionButton = (!isKyoheiSensei && currentMonthData?.average != null) ?
      `<button 
        data-tutor-read-action="satisfaction" data-tutor-id="${escapeHtml(tutor.employee_id).replace(/"/g, '&quot;')}"
        class="text-blue-600 hover:text-blue-800 ml-2"
        title="満足度詳細を表示">
        <i class="fas fa-chart-line"></i>
      </button>` : '';

    const lessonQualityButton = `
      <button
        data-tutor-read-action="quality" data-tutor-id="${escapeHtml(tutor.employee_id).replace(/"/g, '&quot;')}"
        class="ml-2 px-2 py-1 text-xs bg-cyan-100 text-cyan-700 rounded hover:bg-cyan-200 whitespace-nowrap"
        title="表示月のレッスン品質評価を表示">
        <i class="fas fa-clipboard-check mr-1"></i>品質評価
      </button>`;
    const extensionReviewTutorButton = typeof extensionReviewFeatureEnabled !== 'undefined' && extensionReviewFeatureEnabled && currentUser?.role === 'admin' ?
      `<button data-tutor="${erEscape(tutor.employee_id)}" data-er-read-action="open-tutor-analysis" class="ml-2 px-2 py-1 text-xs bg-orange-100 text-orange-700 rounded whitespace-nowrap">延長審査評価</button>` : '';
    
    // レッスン進捗ステータス
    const progressStatus = archivedRoster ? currentMonthData?.progress ?? { count: 0 }
      : getTutorLessonProgressStatus(tutor.notion_name);
    const progressCircle = progressStatus.count > 0
      ? `<div 
          class="w-8 h-8 rounded-full ${progressStatus.color} mx-auto cursor-pointer"
          title="正常: ${progressStatus.normal}名, 遅い: ${progressStatus.slow}名 (${progressStatus.slowRate}%), 非常に遅い: ${progressStatus.verySlow}名 (${progressStatus.verySlowRate}%)"
        ></div>`
      : `<div class="w-8 h-8 rounded-full bg-gray-200 mx-auto" title="データなし"></div>`;
    
    // カウンター色を計算（助っ人依頼とリスケ回数）
    const getCounterColor = (count) => {
      if (count >= 10) return 'text-red-600';
      if (count >= 5) return 'text-orange-600';
      return 'text-gray-900';
    };
    
    // Get monthly counts from tutorMonthlyStats (based on selected month)
    const tutorIdStats = monthActivity.byEmployeeId[tutor.employee_id] || {};
    const helperRequestCount = tutorIdStats.helperRequestCount || 0;
    const helperAcceptedCount = tutorIdStats.helperAcceptedCount || 0;
    const rescheduleCount = monthActivity.rescheduleByName[tutor.tutor_name] || 0;
    
    const requestColor = getCounterColor(helperRequestCount);
    const rescheduleColor = getCounterColor(rescheduleCount);
    
    // わなみさん使用回数（担当生徒の合計）
    const savedWanami = currentMonthData?.wanamiUsage;
    const wanamiUsage = archivedRoster ? (savedWanami == null ? '—' : `${savedWanami}回`) : `<span class="wanami-usage-tutor text-gray-400" data-tutor-notion-name="${studentDisplayAttribute(tutor.notion_name)}">...</span>`;
    
    // 前週との差分バッジ生成ヘルパー
    // delta: 数値差分, suffix: 単位文字列, higherIsBetter: true=増加が緑/減少が赤
    function _diffBadge(currentVal, prevVal, suffix, higherIsBetter) {
      if (prevVal === null || prevVal === undefined || currentVal === '-' || currentVal === null) return '';
      const curr = parseFloat(currentVal);
      const prev = parseFloat(prevVal);
      if (isNaN(curr) || isNaN(prev)) return '';
      const diff = curr - prev;
      if (Math.abs(diff) < 0.005) {
        return `<span class="inline-block text-xs text-gray-400 ml-0.5">±0</span>`;
      }
      const sign = diff > 0 ? '+' : '';
      const colorClass = (diff > 0) === higherIsBetter
        ? 'text-green-600'
        : 'text-red-600';
      const arrow = diff > 0 ? '▲' : '▼';
      return `<span class="inline-block text-xs font-semibold ${colorClass} ml-0.5">${arrow}${sign}${Math.abs(diff).toFixed(2)}${suffix}</span>`;
    }

    // 前週満足度
    const prevSatisfactionValue = prevSnap ? prevSnap.satisfaction_value : null;
    const prevCollectionRate    = prevSnap ? prevSnap.collection_rate    : null;
    const prevSatisfactionScore = prevSnap ? prevSnap.satisfaction_score : null;
    const prevOverallCollectionRate = prevSnap ? prevSnap.overall_collection_rate : null;
    const prevOverallSatisfactionScore = prevSnap ? prevSnap.overall_satisfaction_score : null;
    const prevSnapshotDateStr   = prevSnap ? (prevSnap.snapshot_date ? new Date(prevSnap.snapshot_date).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' }) : '') : '';

    // 差分バッジ
    const satisfactionDiff = _diffBadge(
      satisfactionValue > 0 ? satisfactionValue.toFixed(2) : null,
      prevSatisfactionValue, '', true
    );
    const collectionRateDiff = _diffBadge(
      collectionRateValue > 0 ? collectionRateValue.toFixed(2) : null,
      prevCollectionRate, '%', true
    );
    const satisfactionScoreDiff = _diffBadge(
      satisfactionScoreValue > 0 ? satisfactionScoreValue.toFixed(2) : null,
      prevSatisfactionScore, '', true
    );
    const overallCollectionRateDiff = _diffBadge(
      overallCollectionRateValue > 0 ? overallCollectionRateValue.toFixed(2) : null,
      prevOverallCollectionRate, '%', true
    );
    const overallSatisfactionScoreDiff = _diffBadge(
      overallSatisfactionScore !== '-' ? overallSatisfactionScore : null,
      prevOverallSatisfactionScore, '', true
    );

    // 前週値表示
    const prevSatisfactionDisplay = prevSatisfactionValue !== null
      ? `<div class="text-xs text-gray-400 mt-0.5">前週: ${parseFloat(prevSatisfactionValue).toFixed(2)}</div>`
      : '';
    const prevCollectionRateDisplay = prevCollectionRate !== null
      ? `<div class="text-xs text-gray-400 mt-0.5">前週: ${parseFloat(prevCollectionRate).toFixed(2)}%</div>`
      : '';
    const prevSatisfactionScoreDisplay = prevSatisfactionScore !== null
      ? `<div class="text-xs text-gray-400 mt-0.5">前週: ${parseFloat(prevSatisfactionScore).toFixed(2)}</div>`
      : '';
    const prevOverallCollectionRateDisplay = prevOverallCollectionRate !== null
      ? `<div class="text-xs text-gray-400 mt-0.5">前週: ${parseFloat(prevOverallCollectionRate).toFixed(2)}%</div>`
      : '';
    const prevOverallSatisfactionScoreDisplay = prevOverallSatisfactionScore !== null
      ? `<div class="text-xs text-gray-400 mt-0.5">前週: ${parseFloat(prevOverallSatisfactionScore).toFixed(2)}</div>`
      : '';
    // ─────────────────────────────────────────────────────────────────

    return `
      <tr class="hover:bg-gray-50">
        <td class="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">${studentDisplayText(tutor.employee_id || '-')}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">
          <div class="flex items-center">${studentDisplayText(tutor.tutor_name || '-')}${lessonQualityButton}${extensionReviewTutorButton}</div>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${studentDisplayText(tutor.team || '-')}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center">
          <select
            ${archivedRoster ? 'disabled' : ''}
            data-tutor-setting="section" data-tutor-setting-id="${studentDisplayAttribute(tutor.employee_id)}"
            class="px-2 py-1 text-xs border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-purple-500"
          >
            <option value="" ${!tutor.responsible_section ? 'selected' : ''}>未設定</option>
            <option value="Pro" ${tutor.responsible_section === 'Pro' ? 'selected' : ''}>Pro</option>
            <option value="A" ${tutor.responsible_section === 'A' ? 'selected' : ''}>A</option>
            <option value="B" ${tutor.responsible_section === 'B' ? 'selected' : ''}>B</option>
            <option value="C" ${tutor.responsible_section === 'C' ? 'selected' : ''}>C</option>
          </select>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold text-blue-600">${activeStudentCount}名</td>
        <td data-tutor-booking-id="${studentDisplayAttribute(tutor.employee_id)}" class="px-4 py-3 whitespace-nowrap text-center text-sm text-gray-600">読込中</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center">
          <input 
            type="number"
            ${archivedRoster ? 'disabled' : ''}
            value="${studentDisplayAttribute(tutor.student_capacity || '')}"
            placeholder="-"
            class="w-16 px-2 py-1 text-center border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
            data-tutor-setting="capacity" data-tutor-setting-id="${studentDisplayAttribute(tutor.employee_id)}"
            min="0"
          />
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold">${remainingCapacity}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold ${requestColor}">${helperRequestCount}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold text-gray-900">${helperAcceptedCount}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold ${rescheduleColor}">${rescheduleCount}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center">${progressCircle}</td>
        <td class="px-4 py-3 text-sm text-center">
          <div><span class="font-semibold ${satisfactionColor}">${satisfactionAverage}</span>${satisfactionDiff}${satisfactionButton}</div>
          ${prevSatisfactionDisplay}
        </td>
        <td class="px-4 py-3 text-sm text-center">
          <div><span class="font-semibold ${collectionRateColor}">${collectionRate}</span>${collectionRateDiff}</div>
          ${prevCollectionRateDisplay}
        </td>
        ${showOverallMetrics ? `
        <td class="px-4 py-3 text-sm text-center">
          <div><span class="font-semibold ${overallCollectionRateColor}">${overallCollectionRate}</span>${overallCollectionRateDiff}</div>
          ${prevOverallCollectionRateDisplay}
        </td>` : ''}
        <td class="px-4 py-3 text-sm text-center">
          <div><span class="font-bold ${satisfactionScoreColor}">${satisfactionScore}</span>${satisfactionScoreDiff}</div>
          ${prevSatisfactionScoreDisplay}
        </td>
        ${showOverallMetrics ? `
        <td class="px-4 py-3 text-sm text-center">
          <div><span class="font-bold ${overallSatisfactionScoreColor}">${overallSatisfactionScore}</span>${overallSatisfactionScoreDiff}</div>
          ${prevOverallSatisfactionScoreDisplay}
        </td>` : ''}
        <td class="px-4 py-3 whitespace-nowrap text-sm text-center font-semibold text-blue-600">${wanamiUsage}</td>
      </tr>
    `;
  }).join('');
}

function handleTutorSettingChange(event) {
  const control = event.target?.closest?.('[data-tutor-setting]');
  if (!control || control.disabled || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
      currentPage !== 'tutors' || !document.getElementById('content')?.contains(control)) return;
  const id = control.dataset.tutorSettingId;
  if (!id || !tutors.some(tutor => String(tutor.employee_id) === id && tutor.status === 'アクティブ' &&
      typeof tutor.job_type === 'string' && tutor.job_type.toLowerCase().includes('tutor') &&
      (selectedTeam === 'all' || (tutor.team || '未所属') === selectedTeam))) return;
  if (control.dataset.tutorSetting === 'section' && ['','Pro','A','B','C'].includes(control.value)) return updateTutorSection(id, control.value);
  if (control.dataset.tutorSetting === 'capacity') return updateTutorCapacity(id, control.value);
}

document.addEventListener('change', handleTutorSettingChange);

async function showTutorMinutesQualityModal(employeeId) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'tutors') return;
  const tutor = tutors.find(item => item.employee_id === employeeId);
  if (!tutor) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const year = selectedTutorYear, month = selectedTutorMonth, team = selectedTeam;
  const tutorSnapshot = JSON.stringify(tutor);
  document.getElementById('tutor-minutes-quality-modal')?.remove();

  const modal = document.createElement('div');
  modal.id = 'tutor-minutes-quality-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4';
  modal.innerHTML = `
    <div class="bg-white rounded-xl shadow-xl w-full max-w-5xl max-h-[90vh] flex flex-col">
      <div class="flex items-center justify-between px-6 py-4 border-b">
        <div>
          <h3 class="text-lg font-bold text-gray-800">
            <i class="fas fa-clipboard-check mr-2 text-cyan-600"></i>レッスン品質評価
          </h3>
          <p class="text-sm text-gray-500 mt-1">${escapeHtml(tutor?.tutor_name || employeeId)}・${selectedTutorYear}年${selectedTutorMonth}月</p>
        </div>
        <button data-tutor-read-action="close-quality" class="text-gray-400 hover:text-gray-600">
          <i class="fas fa-times text-xl"></i>
        </button>
      </div>
      <div id="tutor-minutes-quality-content" class="flex-1 overflow-y-auto px-6 py-5">
        <div class="py-16 text-center text-gray-400">
          <i class="fas fa-spinner fa-spin text-3xl mb-3"></i><p>評価結果を読み込み中...</p>
        </div>
      </div>
      <div class="px-6 py-3 border-t flex justify-end">
        <button data-tutor-read-action="close-quality" class="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">閉じる</button>
      </div>
    </div>`;
  modal.addEventListener('click', event => {
    if (event.target === modal) closeTutorMinutesQualityModal();
  });
  document.body.appendChild(modal);

  const container = document.getElementById('tutor-minutes-quality-content');
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role && currentPage === 'tutors' &&
    document.getElementById('content') === root && selectedTutorYear === year && selectedTutorMonth === month && selectedTeam === team &&
    tutors.includes(tutor) && JSON.stringify(tutor) === tutorSnapshot && document.getElementById('tutor-minutes-quality-modal') === modal &&
    document.body.contains(modal) && document.getElementById('tutor-minutes-quality-content') === container && modal.contains(container);
  try {
    const response = await axios.get(
      `${API_BASE}/api/tutors/quality/monthly/${encodeURIComponent(employeeId)}/${year}/${month}`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!current()) return;
    renderTutorMinutesQualityModal(response.data.data);
  } catch (error) {
    if (!current()) return;
    if (container) {
      container.innerHTML = `<div class="py-12 text-center text-red-500">
        <i class="fas fa-exclamation-circle text-3xl mb-3"></i>
        <p>評価結果の取得に失敗しました。</p>
        <p class="text-xs mt-1">時間をおいて再度お試しください</p>
      </div>`;
    }
  }
}

const tutorQualityExportPending = new Set();
async function exportTutorQualityToSheet(button) {
  const root = document.getElementById('content');
  if (!root || !button || button.disabled || !root.contains(button) || !sessionToken ||
      !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'tutors' || tutorQualityExportPending.size) return;
  const targetYear = selectedTutorYear, targetMonth = selectedTutorMonth, team = selectedTeam;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'tutors' && document.getElementById('content') === root && root.contains(button) &&
    selectedTutorYear === targetYear && selectedTutorMonth === targetMonth && selectedTeam === team;
  const originalHTML = button.innerHTML;
  tutorQualityExportPending.add(button);
  button.disabled = true;
  button.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>品質評価を書き出し中...';
  try {
    const response = await axios.post(`${API_BASE}/api/tutors/quality/export`, { year: targetYear, month: targetMonth }, {
      headers: { Authorization: `Bearer ${token}` }, timeout: 120000
    });
    if (!current()) return;
    if (!response.data.success) throw new Error('Quality export rejected');
    const spreadsheetUrl = studentDisplayLink(response.data.spreadsheetUrl);
    const notification = document.createElement('div');
    notification.className = 'fixed top-4 right-4 bg-green-600 text-white px-6 py-3 rounded-lg shadow-lg z-50';
    notification.innerHTML = `
      <i class="fas fa-check-circle mr-2"></i>
      ${targetYear}年${targetMonth}月の品質評価を追記しました<br>
      <span class="text-sm">全体平均＋Tutor ${escapeHtml(String(response.data.tutorCount))}名分</span><br>
      ${spreadsheetUrl ? `<a href="${spreadsheetUrl}" target="_blank" rel="noopener noreferrer" class="underline text-sm">スプレッドシートを開く</a>` : ''}
    `;
    document.body.appendChild(notification);
    setTimeout(() => notification.remove(), 7000);
  } catch {
    if (!current()) return;
    console.error('[Tutor Quality Export] Failed');
    alert('品質評価の書き出しに失敗しました');
  } finally {
    tutorQualityExportPending.delete(button);
    if (document.getElementById('content') === root && root.contains(button)) {
      button.disabled = false;
      button.innerHTML = originalHTML;
    }
  }
}

function closeTutorMinutesQualityModal() {
  document.getElementById('tutor-minutes-quality-modal')?.remove();
}

function renderTutorMinutesQualityModal(data) {
  const container = document.getElementById('tutor-minutes-quality-content');
  if (!container) return;

  const achievedMetricCount = (data.metrics || []).filter(metric => metric.targetAchieved === true).length;
  const evaluatedMetricCount = (data.metrics || []).filter(metric => metric.rate !== null).length;

  container.innerHTML = `
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-5">
      <div class="bg-cyan-50 border border-cyan-200 rounded-lg p-4">
        <div class="text-xs text-gray-500">議事録数</div>
        <div class="text-2xl font-bold text-cyan-700 mt-1">${data.totalMinutes}件</div>
      </div>
      <div class="bg-blue-50 border border-blue-200 rounded-lg p-4">
        <div class="text-xs text-gray-500">厳格評価済み</div>
        <div class="text-2xl font-bold text-blue-700 mt-1">${data.evaluatedMinutes}件</div>
        ${data.missingEvaluationMinutes > 0 ? `<div class="text-xs text-orange-600 mt-1">厳格評価前・未評価 ${data.missingEvaluationMinutes}件</div>` : ''}
        ${data.legacyEvaluationMinutes > 0 ? `<div class="text-xs text-gray-500 mt-1">旧判定 ${data.legacyEvaluationMinutes}件は集計対象外</div>` : ''}
      </div>
      <div class="bg-green-50 border border-green-200 rounded-lg p-4">
        <div class="text-xs text-gray-500">目標達成指標</div>
        <div class="text-2xl font-bold text-green-700 mt-1">${achievedMetricCount}/${evaluatedMetricCount || 0}</div>
      </div>
    </div>

    ${data.evaluatedMinutes === 0 ? `
      <div class="py-10 text-center text-gray-400 border rounded-lg">
        <i class="fas fa-clipboard-check text-4xl mb-3"></i>
        <p>この月には厳格評価済みの議事録がありません。</p>
        <p class="text-xs mt-1">新規生成・再生成、または自動再評価された議事録から集計されます。</p>
      </div>` : `
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        ${(data.metrics || []).map(metric => {
          const hasRate = metric.rate !== null;
          const rateText = hasRate ? `${metric.rate.toFixed(2)}%` : '-';
          const achieved = metric.targetAchieved === true;
          const statusClass = !hasRate
            ? 'bg-gray-100 text-gray-600'
            : achieved
              ? 'bg-green-100 text-green-700'
              : 'bg-red-100 text-red-700';
          const statusLabel = !hasRate ? '対象なし' : achieved ? '目標達成' : '目標未達';
          const rateColor = !hasRate ? 'text-gray-500' : achieved ? 'text-green-700' : 'text-red-700';
          return `
            <div class="border rounded-lg p-4">
              <div class="flex items-start justify-between gap-3">
                <a href="${metric.asanaUrl}" target="_blank" rel="noopener noreferrer"
                   class="font-semibold text-gray-800 hover:text-blue-700 hover:underline">
                  ${escapeHtml(metric.monthlyLabel)}
                  <i class="fas fa-external-link-alt text-xs ml-1"></i>
                </a>
                <span class="px-2 py-1 rounded-full text-xs font-semibold whitespace-nowrap ${statusClass}">${statusLabel}</span>
              </div>
              <div class="flex items-end justify-between mt-4">
                <div class="text-3xl font-bold ${rateColor}">${rateText}</div>
                <div class="text-right text-xs text-gray-500">
                  <div>目標 ${metric.targetRate}%以上</div>
                  <div>${metric.metCount}/${metric.applicableCount}件</div>
                  ${metric.notApplicableCount > 0 ? `<div>対象外 ${metric.notApplicableCount}件</div>` : ''}
                </div>
              </div>
            </div>`;
        }).join('')}
      </div>

      <details class="mt-6 border rounded-lg">
        <summary class="cursor-pointer px-4 py-3 font-semibold text-gray-700 hover:bg-gray-50">
          レッスン別の評価結果（${data.lessons.length}件）
        </summary>
        <div class="overflow-x-auto border-t">
          <table class="min-w-full text-xs">
            <thead class="bg-gray-50 text-gray-500">
              <tr>
                <th class="px-3 py-2 text-left whitespace-nowrap">レッスン日</th>
                <th class="px-3 py-2 text-left whitespace-nowrap">生徒名</th>
                ${minutesQualityMetricDefinitions.map(definition => `<th class="px-3 py-2 text-center min-w-[90px]">${definition.label}</th>`).join('')}
              </tr>
            </thead>
            <tbody class="divide-y">
              ${data.lessons.map(lesson => `
                <tr>
                  <td class="px-3 py-2 whitespace-nowrap">${escapeHtml(lesson.lesson_date || '')}</td>
                  <td class="px-3 py-2 whitespace-nowrap">${escapeHtml(lesson.student_name || lesson.student_id || '')}</td>
                  ${minutesQualityMetricDefinitions.map(definition => {
                    if (lesson.legacyQualityEvaluation) {
                      return '<td class="px-3 py-2 text-center text-orange-500">要再評価</td>';
                    }
                    const metric = lesson.quality_evaluation?.metrics?.[definition.key];
                    if (!metric) return '<td class="px-3 py-2 text-center text-gray-300">-</td>';
                    const display = getMinutesQualityStatusDisplay(metric.status);
                    return `<td class="px-3 py-2 text-center"><span class="inline-flex items-center gap-1 px-2 py-1 rounded-full ${display.badge}" title="${studentDisplayAttribute(metric.evidence || '')}"><i class="fas ${display.icon}"></i>${display.label}</span></td>`;
                  }).join('')}
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </details>`}
  `;
}

// Trigger weekly snapshot manually (admin debug)
async function triggerWeeklySnapshot() {
  try {
    showNotification('スナップショットを取得しています...', 'info');
    const res = await axios.post(`${API_BASE}/api/tutors/weekly-snapshot/trigger`);
    if (res.data.success) {
      showNotification(`スナップショットを取得しました（${res.data.savedCount}件保存）`, 'success');
      // リロード
      await loadTutorWeeklySnapshot();
      renderTutorsPage();
    } else {
      showNotification('スナップショットの取得に失敗しました', 'error');
    }
  } catch (e) {
    console.error('[Snapshot] Error:', e);
    showNotification('スナップショットの取得でエラーが発生しました', 'error');
  }
}

// Update tutor student capacity
async function updateTutorCapacity(employeeId, capacity) {
  try {
    const capacityValue = capacity === '' ? null : parseInt(capacity, 10);
    
    const response = await axios.put(`${API_BASE}/api/tutors/${encodeURIComponent(employeeId)}/capacity`, {
      student_capacity: capacityValue
    });
    
    if (response.data.success) {
      // Update local tutor data
      const tutor = tutors.find(t => t.employee_id === employeeId);
      if (tutor) {
        tutor.student_capacity = capacityValue;
      }
      
      // Re-render tutors page to update remaining capacity
      renderTutorsPage();
      
      console.log('生徒数上限を更新しました');
    } else {
      alert('生徒数上限の更新に失敗しました');
    }
  } catch (error) {
    console.error('Error updating tutor capacity:', error);
    alert('生徒数上限の更新中にエラーが発生しました');
  }
}

// Update tutor responsible section
async function updateTutorSection(employeeId, section) {
  try {
    const sectionValue = section === '' ? null : section;
    
    const response = await axios.put(`${API_BASE}/api/tutors/${encodeURIComponent(employeeId)}/section`, {
      responsible_section: sectionValue
    });
    
    if (response.data.success) {
      // Update local tutor data
      const tutor = tutors.find(t => t.employee_id === employeeId);
      if (tutor) {
        tutor.responsible_section = sectionValue;
      }
      console.log('担当セクションを更新しました');
    } else {
      alert('担当セクションの更新に失敗しました');
    }
  } catch (error) {
    console.error('Error updating tutor section:', error);
    alert('担当セクションの更新中にエラーが発生しました');
  }
}

// Export tutor satisfaction data to spreadsheet
const tutorSatisfactionExportPending = new Set();
async function exportTutorSatisfactionToSheet(button = globalThis.event?.target?.closest?.('button')) {
  const root = document.getElementById('content');
  if (!root || !button || button.disabled || !root.contains(button) || !sessionToken ||
      !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'tutors' || tutorSatisfactionExportPending.size) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const year = selectedTutorYear, month = selectedTutorMonth, team = selectedTeam;
  let expectedTutors = tutors, expectedData = satisfactionData;
  let snapshot = JSON.stringify([tutors, satisfactionData, students, tutorWeeklySnapshotData]);
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role && currentPage === 'tutors' &&
    document.getElementById('content') === root && root.contains(button) && selectedTutorYear === year && selectedTutorMonth === month &&
    selectedTeam === team && tutors === expectedTutors && satisfactionData === expectedData &&
    JSON.stringify([tutors, satisfactionData, students, tutorWeeklySnapshotData]) === snapshot;
  const originalHTML = button.innerHTML;
  tutorSatisfactionExportPending.add(button);
  try {
    button.disabled = true;
    button.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>書き出し中...';
    
    // Ensure tutors data is loaded
    if (!tutors || tutors.length === 0) {
      try {
        const tutorsRes = await axios.get(`${API_BASE}/api/tutors`);
        if (!current()) return;
        tutors = tutorsRes.data.data;
        expectedTutors = tutors;
        snapshot = JSON.stringify([tutors, satisfactionData, students, tutorWeeklySnapshotData]);
      } catch (error) {
        if (!current()) return;
        console.error('[Export] Failed to load tutors');
        alert('Tutorデータの読み込みに失敗しました');
        button.disabled = false;
        button.innerHTML = originalHTML;
        return;
      }
    }
    
    // Ensure satisfaction data is loaded
    if (!satisfactionData || Object.keys(satisfactionData).length === 0) {
      try {
        const res = await axios.get(`${API_BASE}/api/tutors/satisfaction/all`);
        if (!current()) return;
        satisfactionData = res.data.data || {};
        expectedData = satisfactionData;
        snapshot = JSON.stringify([tutors, satisfactionData, students, tutorWeeklySnapshotData]);
      } catch (error) {
        if (!current()) return;
        console.error('[Export] Failed to load satisfaction data');
        alert('満足度データの読み込みに失敗しました');
        button.disabled = false;
        button.innerHTML = originalHTML;
        return;
      }
    }
    
    // Collect all unique months from satisfactionData
    const allMonths = new Set();
    Object.values(satisfactionData).forEach(tutorData => {
      Object.keys(tutorData).forEach(yearMonth => {
        allMonths.add(yearMonth);
      });
    });
    
    // Sort months (oldest first)
    for (const [month, entry] of Object.entries(satisfactionLessonCompletionByMonth)) {
      if (entry.history?.source === 'closed-month' || entry.history?.archivedByName) allMonths.add(month);
    }
    const sortedMonths = Array.from(allMonths).sort((a, b) => {
      const [yearA, monthA] = a.split('/').map(Number);
      const [yearB, monthB] = b.split('/').map(Number);
      return yearA !== yearB ? yearA - yearB : monthA - monthB;
    });
    
    if (sortedMonths.length === 0) {
      alert('満足度データがありません');
      button.disabled = false;
      button.innerHTML = originalHTML;
      return;
    }

    // 各月について、画面と同じ集計対象数を取得する
    await Promise.all(sortedMonths.map(monthKey => {
      const [year, month] = monthKey.split('/').map(Number);
      return loadSatisfactionLessonCompletion(year, month);
    }));
    if (!current()) return;
    
    // Get active tutors (excluding きょうへい先生)
    if (tutors.length > 0) {
    }
    
    // First, let's see all tutors with 'tutor' in job_type
    const allTutorsByJobType = tutors.filter(t => t.job_type && t.job_type.toLowerCase().includes('tutor'));
    
    if (allTutorsByJobType.length > 0) {
      
      // Show unique status values
      const uniqueStatuses = [...new Set(allTutorsByJobType.map(t => t.status))];
    }
    
    const activeTutors = tutors.filter(t => {
      const isActive = t.status === 'アクティブ';
      const hasJobType = t.job_type && t.job_type.toLowerCase().includes('tutor');
      const notKyohei = t.tutor_name !== 'きょうへい先生';
      
      if (!isActive && hasJobType) {
      }
      
      return isActive && hasJobType && notKyohei;
    });
    
    
    const activeTutorIds = new Set(activeTutors.map(tutor => tutor.employee_id));
    for (const month of sortedMonths) {
      for (const tutor of satisfactionLessonCompletionByMonth[month]?.history?.roster ?? []) {
        if (tutor.tutor_name === 'きょうへい先生' || activeTutorIds.has(tutor.employee_id)) continue;
        activeTutors.push(tutor);
        activeTutorIds.add(tutor.employee_id);
      }
    }

    if (activeTutors.length === 0) {
      console.error('[Export] No active tutors found.');
      console.error('[Export] Possible solutions:');
      console.error('  1. Check if status field exactly matches "アクティブ" (no extra spaces)');
      console.error('  2. Verify job_type contains "tutor"');
      console.error('  3. Check database/Notion sync');
      alert('アクティブなTutorが見つかりません\n\nコンソールログを確認してください（F12キー）');
      button.disabled = false;
      button.innerHTML = originalHTML;
      return;
    }
    
    // Prepare data rows
    const rows = [];
    
    // Header row
    const headerRow = ['Tutor名', '項目', ...sortedMonths];
    rows.push(headerRow);
    
    // Data rows for each tutor
    activeTutors.forEach(tutor => {
      const tutorName = tutor.tutor_name;
      const tutorSatisfactionData = getTutorSatisfactionData(tutor);
      
      
      // Row 1: レッスン満足度
      const satisfactionRow = [tutorName, 'レッスン満足度'];
      sortedMonths.forEach(month => {
        const monthData = tutorSatisfactionData[month];
        satisfactionRow.push(monthData?.average != null ? (monthData.average * 10).toFixed(2) : '');
      });
      rows.push(satisfactionRow);
      
      // Row 2: レッスン回収率
      const lessonCollectionRow = ['', 'レッスン回収率'];
      sortedMonths.forEach(month => {
        const monthData = tutorSatisfactionData[month];
        if (Object.hasOwn(monthData ?? {}, 'lessonCollectionRate')) {
          lessonCollectionRow.push(monthData.lessonCollectionRate?.toFixed(2) ?? '-');
          return;
        }
        if (monthData) {
          const [year, monthNumber] = month.split('/').map(Number);
          const denominator = getSatisfactionDenominator(tutor, year, monthNumber);
          const collectionRate = denominator > 0
            ? ((monthData.count / denominator) * 100).toFixed(2)
            : '-';
          lessonCollectionRow.push(collectionRate);
        } else {
          lessonCollectionRow.push('');
        }
      });
      rows.push(lessonCollectionRow);

      // Row 3: 全体回収率
      const allCollectionRow = ['', '全体回収率'];
      sortedMonths.forEach(month => {
        const monthData = tutorSatisfactionData[month];
        if (Object.hasOwn(monthData ?? {}, 'allCollectionRate')) {
          allCollectionRow.push(monthData.allCollectionRate?.toFixed(2) ?? '-');
          return;
        }
        if (monthData) {
          const [year, monthNumber] = month.split('/').map(Number);
          const denominator = getOverallSatisfactionDenominator(tutor, year, monthNumber);
          allCollectionRow.push(denominator > 0
            ? ((monthData.count / denominator) * 100).toFixed(2)
            : '-');
        } else {
          allCollectionRow.push('');
        }
      });
      rows.push(allCollectionRow);
      
      // Row 4: レッスン満足度スコア
      const lessonScoreRow = ['', 'レッスン満足度スコア'];
      sortedMonths.forEach(month => {
        const monthData = tutorSatisfactionData[month];
        if (Object.hasOwn(monthData ?? {}, 'lessonSatisfactionScore')) {
          lessonScoreRow.push(monthData.lessonSatisfactionScore?.toFixed(2) ?? '-');
          return;
        }
        if (monthData) {
          const [year, monthNumber] = month.split('/').map(Number);
          const denominator = getSatisfactionDenominator(tutor, year, monthNumber);
          const collectionRate = denominator > 0
            ? (monthData.count / denominator) * 100
            : null;
          const satisfactionValue = monthData.average * 10;
          const satisfactionScore = collectionRate !== null && collectionRate > 0 && satisfactionValue > 0
            ? (satisfactionValue * collectionRate / 100).toFixed(2)
            : '-';
          lessonScoreRow.push(satisfactionScore);
        } else {
          lessonScoreRow.push('');
        }
      });
      rows.push(lessonScoreRow);

      // Row 5: 全体満足度スコア
      const allScoreRow = ['', '全体満足度スコア'];
      sortedMonths.forEach(month => {
        const monthData = tutorSatisfactionData[month];
        if (Object.hasOwn(monthData ?? {}, 'allSatisfactionScore')) {
          allScoreRow.push(monthData.allSatisfactionScore?.toFixed(2) ?? '-');
          return;
        }
        if (monthData) {
          const [year, monthNumber] = month.split('/').map(Number);
          const denominator = getOverallSatisfactionDenominator(tutor, year, monthNumber);
          const collectionRate = denominator > 0 ? (monthData.count / denominator) * 100 : null;
          const satisfactionValue = monthData.average * 10;
          allScoreRow.push(collectionRate !== null && collectionRate > 0 && satisfactionValue > 0
            ? (satisfactionValue * collectionRate / 100).toFixed(2)
            : '-');
        } else {
          allScoreRow.push('');
        }
      });
      rows.push(allScoreRow);
    });
    
    if (rows.length > 1) {
    }
    
    // Send to backend API
    if (!current()) return;
    const response = await axios.post(`${API_BASE}/api/tutors/export-satisfaction`, {
      rows: rows,
      sortedMonths: sortedMonths,
      isManualExport: true,
      rowGroupSize: 5
    }, {
      headers: { 'Authorization': `Bearer ${token}` },
      timeout: 120000 // 120 seconds timeout for large exports
    });
    
    if (!current()) return;
    
    if (response.data.success) {
      const spreadsheetUrl = studentDisplayLink(response.data.spreadsheetUrl);
      const notification = document.createElement('div');
      notification.className = 'fixed top-4 right-4 bg-green-600 text-white px-6 py-3 rounded-lg shadow-lg z-50';
      notification.innerHTML = `
        <i class="fas fa-check-circle mr-2"></i>
        スプレッドシートに書き出しました<br>
        ${spreadsheetUrl ? `<a href="${spreadsheetUrl}" target="_blank" rel="noopener noreferrer" class="underline text-sm">スプレッドシートを開く</a>` : ''}
      `;
      document.body.appendChild(notification);
      
      setTimeout(() => {
        notification.remove();
      }, 5000);
      
    } else {
      console.error('[Export] Export failed');
      alert('書き出しに失敗しました');
    }
  } catch (error) {
    if (!current()) return;
    console.error('[Export] Error exporting satisfaction data');
    alert('書き出し中にエラーが発生しました');
  } finally {
    tutorSatisfactionExportPending.delete(button);
    if (document.getElementById('content') === root && root.contains(button)) { button.disabled = false; button.innerHTML = originalHTML; }
  }
}

// Show satisfaction modal for a tutor
let satisfactionModalReadGeneration = 0;
async function showSatisfactionModal(tutorEmployeeId) {
  const generation = ++satisfactionModalReadGeneration, root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'tutors') return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const year = selectedTutorYear, month = selectedTutorMonth, team = selectedTeam, cache = satisfactionData;
  let modal = document.getElementById('satisfactionModal');
  const showOverallMetrics = canViewOverallSatisfactionMetrics();
  const findTutor = () => {
    const roster = satisfactionLessonCompletionByMonth[`${year}/${month}`]?.history?.roster ?? tutors;
    return roster.find(t => t.employee_id === tutorEmployeeId);
  };
  const tutor = findTutor();
  if (!tutor) {
    alert('Tutor情報が見つかりません');
    return;
  }
  const tutorName = tutor.tutor_name;
  const tutorSatisfactionData = getTutorSatisfactionData(tutor);
  const selectedYearMonth = `${year}/${month}`;
  const archive = satisfactionLessonCompletionByMonth[selectedYearMonth]?.history;
  const usingSnapshot = archive?.source === 'closed-month';
  const tutorId = tutor.employee_id, tutorNameSnapshot = tutor.tutor_name;
  const dataSnapshot = usingSnapshot ? null : JSON.stringify(getTutorSatisfactionData(tutor, false));
  const current = () => generation === satisfactionModalReadGeneration && sessionToken === token && currentUser?.id === userId &&
    currentUser?.role === role && currentPage === 'tutors' && document.getElementById('content') === root &&
    selectedTutorYear === year && selectedTutorMonth === month && selectedTeam === team &&
    findTutor() === tutor && tutor.employee_id === tutorId && tutor.tutor_name === tutorNameSnapshot &&
    (usingSnapshot ? satisfactionLessonCompletionByMonth[selectedYearMonth]?.history === archive
      : satisfactionData === cache && JSON.stringify(getTutorSatisfactionData(tutor, false)) === dataSnapshot) &&
    document.getElementById('satisfactionModal') === modal;
  let currentMonthData = tutorSatisfactionData[selectedYearMonth];

  if (currentMonthData?.average == null) {
    alert('表示月の満足度データがありません');
    return;
  }
  
  // 詳細グラフの各月の集計対象数を取得する
  const months = Object.keys(tutorSatisfactionData).filter(key => tutorSatisfactionData[key]?.average != null).sort((a, b) => {
    const [yearA, monthA] = a.split('/').map(Number);
    const [yearB, monthB] = b.split('/').map(Number);
    return yearA !== yearB ? yearA - yearB : monthA - monthB;
  });
  if (!Array.isArray(currentMonthData.chart)) {
    await Promise.all(months.map(monthKey => {
      const [year, month] = monthKey.split('/').map(Number);
      return loadSatisfactionLessonCompletion(year, month);
    }));
  }
  if (!current()) return;
  const updatedData = getTutorSatisfactionData(tutor);
  currentMonthData = updatedData[selectedYearMonth];
  if (currentMonthData?.average == null) return;

  const activeStudentCount = getOverallSatisfactionDenominator(tutor, year, month);
  const baseStudentCountModal = getSatisfactionDenominator(tutor, year, month);
  const formatDenominator = count => count === null ? '記録なし' : `${count}名`;
  const collectionRateFor = (count, denominator) =>
    denominator === null ? null : denominator > 0 ? count / denominator * 100 : 0;
  const formatRate = value => value === null ? '—' : `${value.toFixed(2)}%`;
  const formatScore = value => value === null ? '—' : value.toFixed(2);
  
  const formatDetailScore = value => Number.isFinite(Number(value)) ? Number(value).toFixed(2) : '-';
  const studentNameById = new Map(students.map(student => [
    normalizeSatisfactionStudentId(student.student_id),
    student.name
  ]));
  const responseDetails = currentMonthData.responses || currentMonthData.reasons || [];
  const reasonsHtml = responseDetails.map(response => {
    const studentId = normalizeSatisfactionStudentId(response.studentId);
    const studentName = Array.isArray(currentMonthData.chart)
      ? response.studentName : studentNameById.get(studentId) || response.studentName || studentId || '生徒情報なし';
    const answeredAt = response.timestamp
      ? new Date(response.timestamp).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })
      : '-';
    return `
      <details class="border border-gray-200 rounded-lg bg-white mb-2">
        <summary class="cursor-pointer px-4 py-3 flex justify-between items-center hover:bg-gray-50">
          <span class="font-semibold text-blue-700">${escapeHtml(studentName)}</span>
          <span class="text-sm font-semibold ${response.score >= 9 ? 'text-green-600' : 'text-orange-600'}">評価: ${formatDetailScore(response.score)}</span>
        </summary>
        <div class="px-4 pb-4 text-sm">
          <div class="grid grid-cols-2 md:grid-cols-5 gap-3 mb-3">
            <div><span class="text-gray-500">総合満足度</span><div class="font-semibold">${formatDetailScore(response.score)}</div></div>
            <div><span class="text-gray-500">寄り添い</span><div class="font-semibold">${formatDetailScore(response.empathy)}</div></div>
            <div><span class="text-gray-500">アドバイス</span><div class="font-semibold">${formatDetailScore(response.advice)}</div></div>
            <div><span class="text-gray-500">分かりやすさ</span><div class="font-semibold">${formatDetailScore(response.clarity)}</div></div>
            <div><span class="text-gray-500">相談しやすさ</span><div class="font-semibold">${formatDetailScore(response.approachability)}</div></div>
          </div>
          <div class="text-gray-500 mb-1">理由</div>
          <p class="text-gray-700 whitespace-pre-wrap">${escapeHtml(response.reason || '記載なし')}</p>
          <div class="text-xs text-gray-400 mt-3">学籍番号: ${escapeHtml(studentId || '-')} / 回答日時: ${escapeHtml(answeredAt)}</div>
        </div>
      </details>
    `;
  }).join('') || '<p class="text-sm text-gray-500">表示できる回答詳細がありません。</p>';
  
  // Build historical chart data (all months with data)
  // 各月の集計対象数を使用する
  const chartData = currentMonthData.chart ?? months.filter(m => updatedData[m]?.average != null).map(m => {
    const data = updatedData[m];
    const [chartYear, chartMonth] = m.split('/').map(Number);
    // レッスン満足度: 平均 × 10 (0-10 → 0-100)
    const satisfactionValue = data.average * 10;
    // 回収率: 各月に同じ25日締めの分母条件を適用
    const isSelectedMonth = (m === selectedYearMonth);
    const denomForChart = isSelectedMonth
      ? baseStudentCountModal
      : getSatisfactionDenominator(tutor, chartYear, chartMonth);
    const collectionRate = Object.hasOwn(data, 'lessonCollectionRate')
      ? data.lessonCollectionRate : collectionRateFor(data.count, denomForChart);
    const allDenomForChart = getOverallSatisfactionDenominator(tutor, chartYear, chartMonth);
    const allCollectionRate = Object.hasOwn(data, 'allCollectionRate')
      ? data.allCollectionRate : collectionRateFor(data.count, allDenomForChart);
    // 満足度スコア: レッスン満足度 × 回収率(数値) / 100
    const satisfactionScore = Object.hasOwn(data, 'lessonSatisfactionScore') ? data.lessonSatisfactionScore
      : collectionRate === null ? null : satisfactionValue * collectionRate / 100;
    
    return {
      month: m,
      average: data.average,
      satisfactionValue: satisfactionValue, // 0-100スケール
      count: data.count,
      collectionRate: collectionRate,
      satisfactionScore: satisfactionScore,
      allCollectionRate,
      allSatisfactionScore: Object.hasOwn(data, 'allSatisfactionScore') ? data.allSatisfactionScore
        : allCollectionRate === null ? null : satisfactionValue * allCollectionRate / 100
    };
  });
  
  const chartLabels = chartData.map(d => d.month.replace('/', '年') + '月');
  const chartSatisfactionValues = chartData.map(d => d.satisfactionValue); // 0-100スケールの満足度
  const chartCounts = chartData.map(d => d.count);
  const chartScores = chartData.map(d => d.satisfactionScore);
  const chartAllScores = chartData.map(d => d.allSatisfactionScore);
  
  // Calculate current month values (baseStudentCountModal を使用)
  const currentSatisfactionValue = currentMonthData.average * 10;
  const summaryRate = (field, denominator) => denominator === 0 ? 0 : Object.hasOwn(currentMonthData, field)
    ? currentMonthData[field] : collectionRateFor(currentMonthData.count, denominator);
  const summaryScore = (field, rate) => rate === 0 ? 0 : Object.hasOwn(currentMonthData, field)
    ? currentMonthData[field] : rate === null ? null : currentSatisfactionValue * rate / 100;
  const currentCollectionRate = summaryRate('lessonCollectionRate', baseStudentCountModal);
  const currentAllCollectionRate = summaryRate('allCollectionRate', activeStudentCount);
  const currentSatisfactionScore = summaryScore('lessonSatisfactionScore', currentCollectionRate);
  const currentAllSatisfactionScore = summaryScore('allSatisfactionScore', currentAllCollectionRate);
  
  // Color coding for modal summary
  const modalSatisfactionColor = currentSatisfactionValue < 80 ? 'text-red-600' : 'text-purple-600';
  const modalCollectionRateColor = currentCollectionRate < 50 ? 'text-red-600' : 'text-green-600';
  const modalSatisfactionScoreColor = currentSatisfactionScore < 60 ? 'text-red-600' : 'text-indigo-600';
  const modalAllCollectionRateColor = currentAllCollectionRate < 50 ? 'text-red-600' : 'text-green-600';
  const modalAllSatisfactionScoreColor = currentAllSatisfactionScore < 60 ? 'text-red-600' : 'text-indigo-600';
  
  // Create modal
  const modalHtml = `
    <div id="satisfactionModal" class="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50" data-tutor-satisfaction-backdrop>
      <div class="bg-white rounded-lg shadow-xl max-w-4xl w-full max-h-[90vh] overflow-y-auto">
        <div class="p-6">
          <div class="flex justify-between items-center mb-4">
            <h3 class="text-2xl font-bold text-gray-800">
              <i class="fas fa-chart-line mr-2"></i>
              ${tutorName} - レッスン満足度
            </h3>
            <button data-tutor-read-action="close-satisfaction" class="text-gray-500 hover:text-gray-700">
              <i class="fas fa-times text-xl"></i>
            </button>
          </div>
          
          <!-- Current month summary -->
          <div class="bg-purple-50 rounded-lg p-4 mb-6">
            <h4 class="font-semibold text-gray-800 mb-2">表示月 (${selectedYearMonth.replace('/', '年')}月)
              <span class="ml-2 text-xs font-normal text-gray-500">レッスン回収率の対象生徒数 ${formatDenominator(baseStudentCountModal)}</span>
              ${showOverallMetrics ? `<span class="ml-2 text-xs font-normal text-gray-500">全体回収率の対象生徒数 ${formatDenominator(activeStudentCount)}</span>` : ''}
            </h4>
            <div class="grid grid-cols-2 md:grid-cols-3 ${showOverallMetrics ? 'xl:grid-cols-6' : 'xl:grid-cols-4'} gap-4">
              <div>
                <div class="text-sm text-gray-600">レッスン満足度</div>
                <div class="text-3xl font-bold ${modalSatisfactionColor}">${currentSatisfactionValue.toFixed(2)}</div>
              </div>
              <div>
                <div class="text-sm text-gray-600">回答数</div>
                <div class="text-3xl font-bold text-blue-600">${currentMonthData.count == null ? '—' : `${currentMonthData.count}件`}</div>
              </div>
              <div>
                <div class="text-sm text-gray-600">レッスン回収率</div>
                <div class="text-3xl font-bold ${modalCollectionRateColor}">${formatRate(currentCollectionRate)}</div>
              </div>
              <div>
                <div class="text-sm text-gray-600">レッスン満足度スコア</div>
                <div class="text-3xl font-bold ${modalSatisfactionScoreColor}">${formatScore(currentSatisfactionScore)}</div>
              </div>
              ${showOverallMetrics ? `
              <div>
                <div class="text-sm text-gray-600">全体回収率</div>
                <div class="text-3xl font-bold ${modalAllCollectionRateColor}">${formatRate(currentAllCollectionRate)}</div>
              </div>
              <div>
                <div class="text-sm text-gray-600">全体満足度スコア</div>
                <div class="text-3xl font-bold ${modalAllSatisfactionScoreColor}">${formatScore(currentAllSatisfactionScore)}</div>
              </div>` : ''}
            </div>
            <div class="border-t border-purple-200 mt-4 pt-4">
              <div class="text-sm font-semibold text-gray-700 mb-2">評価項目平均（10点満点）</div>
              <div class="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div class="bg-white rounded p-3"><div class="text-xs text-gray-500">寄り添い</div><div class="text-xl font-bold text-purple-700">${formatDetailScore(currentMonthData.criteriaAverages?.empathy)}</div></div>
                <div class="bg-white rounded p-3"><div class="text-xs text-gray-500">アドバイス</div><div class="text-xl font-bold text-purple-700">${formatDetailScore(currentMonthData.criteriaAverages?.advice)}</div></div>
                <div class="bg-white rounded p-3"><div class="text-xs text-gray-500">分かりやすさ</div><div class="text-xl font-bold text-purple-700">${formatDetailScore(currentMonthData.criteriaAverages?.clarity)}</div></div>
                <div class="bg-white rounded p-3"><div class="text-xs text-gray-500">相談しやすさ</div><div class="text-xl font-bold text-purple-700">${formatDetailScore(currentMonthData.criteriaAverages?.approachability)}</div></div>
              </div>
            </div>
          </div>
          
          <!-- Historical chart -->
          <div class="mb-6">
            <h4 class="font-semibold text-gray-800 mb-3">過去の満足度推移</h4>
            <canvas id="satisfactionChart"></canvas>
          </div>
          
          <!-- Reasons list -->
          <div>
            <h4 class="font-semibold text-gray-800 mb-3">表示月のフィードバック${currentMonthData.count == null ? '' : ` (${currentMonthData.count}件)`}</h4>
            <div class="max-h-96 overflow-y-auto">
              ${reasonsHtml}
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
  
  if (!current()) return;
  modal?.remove();
  document.body.insertAdjacentHTML('beforeend', modalHtml);
  modal = document.getElementById('satisfactionModal');
  
  // Render chart
  setTimeout(() => {
    if (!current() || !modal || !document.body.contains(modal)) return;
    const canvas = document.getElementById('satisfactionChart');
    if (!canvas || !modal.contains(canvas)) return;
    const ctx = canvas.getContext('2d');
    new Chart(ctx, {
      type: 'line',
      data: {
        labels: chartLabels,
        datasets: [
          {
            label: 'レッスン満足度 (0-100)',
            data: chartSatisfactionValues,
            borderColor: 'rgb(147, 51, 234)',
            backgroundColor: 'rgba(147, 51, 234, 0.1)',
            yAxisID: 'y',
            tension: 0.3
          },
          {
            label: '回答数',
            data: chartCounts,
            borderColor: 'rgb(59, 130, 246)',
            backgroundColor: 'rgba(59, 130, 246, 0.1)',
            yAxisID: 'y1',
            tension: 0.3
          },
          {
            label: 'レッスン満足度スコア',
            data: chartScores,
            borderColor: 'rgb(99, 102, 241)',
            backgroundColor: 'rgba(99, 102, 241, 0.1)',
            yAxisID: 'y',
            tension: 0.3
          },
          ...(showOverallMetrics ? [{
            label: '全体満足度スコア',
            data: chartAllScores,
            borderColor: 'rgb(16, 185, 129)',
            backgroundColor: 'rgba(16, 185, 129, 0.1)',
            yAxisID: 'y',
            tension: 0.3
          }] : [])
        ]
      },
      options: {
        responsive: true,
        interaction: {
          mode: 'index',
          intersect: false
        },
        scales: {
          y: {
            type: 'linear',
            display: true,
            position: 'left',
            title: {
              display: true,
              text: 'レッスン満足度 / 満足度スコア'
            },
            min: 0,
            max: 100
          },
          y1: {
            type: 'linear',
            display: true,
            position: 'right',
            title: {
              display: true,
              text: '回答数'
            },
            grid: {
              drawOnChartArea: false
            }
          }
        }
      }
    });
  }, 100);
}

// Close satisfaction modal
function closeSatisfactionModal(event) {
  if (event && event.target.id !== 'satisfactionModal') return;
  satisfactionModalReadGeneration++;
  const modal = document.getElementById('satisfactionModal');
  if (modal) {
    modal.remove();
  }
}

// ========== Helper Functions ==========

// Get lesson progress status color
function getLessonProgressStatus(lessonProgress, continuedMonths) {
  if (!lessonProgress || !continuedMonths || continuedMonths === 0) {
    return { color: '', label: '' };
  }
  
  const expectedProgress = continuedMonths * 2;
  const progressRate = lessonProgress / expectedProgress;
  
  if (progressRate >= 0.7) {
    return { color: 'bg-blue-100', label: '正常' };
  } else if (progressRate >= 0.4) {
    return { color: 'bg-yellow-100', label: '遅い' };
  } else {
    return { color: 'bg-red-100', label: '非常に遅い' };
  }
}

// Get result overall color class
function getResultOverallColor(result) {
  if (!result || result === '-') return 'text-gray-600';
  
  const upper = result.toUpperCase();
  if (upper === 'S') return 'text-purple-600 font-bold';
  if (upper === 'A') return 'text-blue-600 font-bold';
  if (upper === 'B') return 'text-green-600';
  if (upper === 'C') return 'text-yellow-600';
  if (upper === 'D') return 'text-red-600';
  return 'text-gray-600';
}

// ========== Today's Lessons Page ==========

// Render Today's Lessons Page
// 現在表示中のレッスン日付（デフォルトは今日）
let currentLessonDate = new Date();

async function renderTodayLessonsPage() {
  const content = document.getElementById('content');
  
  // Load today's lesson dates (current month)
  await loadTodayLessonDates();
  
  // Get display date (can be today, yesterday, or tomorrow)
  const displayDate = new Date(currentLessonDate);
  
  // 月をまたいだ場合（例：8/1 → 前日 7/31）、表示月のデータを追加でロードする
  const today = new Date();
  const displayYear  = displayDate.getFullYear();
  const displayMonth = displayDate.getMonth() + 1;
  const todayYear    = today.getFullYear();
  const todayMonth   = today.getMonth() + 1;
  if (displayYear !== todayYear || displayMonth !== todayMonth) {
    await _loadLessonMonthIfNeeded(displayYear, displayMonth);
  }

  // Load lesson report status for display date
  const displayDateStr = `${displayDate.getFullYear()}-${String(displayDate.getMonth() + 1).padStart(2, '0')}-${String(displayDate.getDate()).padStart(2, '0')}`;
  await loadLessonReportStatus(displayDateStr);
  let monthlyExtensionTargets = null;
  try {
    const response = await axios.get(`${API_BASE}/api/extensions/monthly-targets`);
    if (response.data.success) monthlyExtensionTargets = new Map(response.data.data.map(row => [row.studentId, row]));
  } catch { /* Keep lessons visible when the extension app is unavailable. */ }
  const displayDay = displayDate.getDate();
  
  console.log(`Display date: ${displayMonth}/${displayDay}`);
  console.log('Total students:', students.length);
  console.log('Lesson dates sample:', Object.keys(lessonDates).slice(0, 5).map(id => ({
    id,
    dates: lessonDates[id].map(d => d.formatted)
  })));
  
  // Filter students who have lessons on the display date
  let dayStudents = students.filter(student => {
    const dates = lessonDates[student.student_id] || [];
    const hasLessonOnDate = dates.some(d => {
      // Compare formatted date strings (M/D format)
      const dateFormatted = `${displayMonth}/${displayDay}`;
      return d.formatted === dateFormatted;
    });
    return hasLessonOnDate;
  });
  
  console.log('Day students count (before filter):', dayStudents.length);
  console.log('Selected tutor:', selectedTutor);
  
  // Apply tutor filter
  if (selectedTutor !== 'all') {
    console.log('Filtering by tutor:', selectedTutor);
    dayStudents = dayStudents.filter(s => s.homeroom_tutor === selectedTutor);
    console.log('Day students count (after filter):', dayStudents.length);
  }
  
  const isToday = displayDate.toDateString() === today.toDateString();
  const dateLabel = isToday ? '今日のレッスン' : 'レッスン一覧';

  content.innerHTML = `
    <!-- Custom Styles -->
    <style>
      @keyframes pulse-glow {
        0%, 100% {
          opacity: 1;
          box-shadow: 0 4px 6px -1px rgba(251, 191, 36, 0.5), 0 2px 4px -1px rgba(251, 191, 36, 0.3);
        }
        50% {
          opacity: 0.8;
          box-shadow: 0 10px 15px -3px rgba(251, 191, 36, 0.7), 0 4px 6px -2px rgba(251, 191, 36, 0.5);
        }
      }
      .animate-pulse-glow {
        animation: pulse-glow 2s ease-in-out infinite;
      }
    </style>
    
    <!-- Header with Date Navigation -->
    <div class="bg-gradient-to-r from-blue-600 to-indigo-600 rounded-lg shadow-lg p-6 mb-6 text-white">
      <div class="flex items-center justify-between">
        <div class="flex-1">
          <h2 class="text-2xl font-bold mb-2 flex items-center gap-3">
            <button data-today-action="previous" class="px-3 py-1 bg-white/20 hover:bg-white/30 rounded transition">
              <i class="fas fa-chevron-left"></i>
            </button>
            <span>
              <i class="fas fa-calendar-day mr-2"></i>
              ${dateLabel} (${displayDate.getFullYear()}年${displayMonth}月${displayDay}日)
              ${isToday ? '<span class="text-xs bg-yellow-400 text-blue-900 px-2 py-1 rounded ml-2">TODAY</span>' : ''}
            </span>
            <button data-today-action="next" class="px-3 py-1 bg-white/20 hover:bg-white/30 rounded transition">
              <i class="fas fa-chevron-right"></i>
            </button>
            ${!isToday ? `<button data-today-action="today" class="px-3 py-2 text-sm bg-yellow-400 text-blue-900 hover:bg-yellow-300 rounded transition">
              <i class="fas fa-calendar-day mr-1"></i>今日に戻る
            </button>` : ''}
          </h2>
          <p class="text-blue-100">レッスンがある生徒様: ${dayStudents.length}名</p>
        </div>
      </div>
    </div>

    <!-- Controls -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <!-- Tutor Filter -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-filter mr-2"></i>
            担当Tutor絞り込み
          </label>
          <select id="tutor-filter-today" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
            <option value="all" ${selectedTutor === 'all' ? 'selected' : ''}>すべてのTutor</option>
            ${getTutorOptions()}
          </select>
        </div>
      </div>

      <!-- Actions -->
      <div class="mt-4 flex gap-2">
        <button onclick="refreshData()" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
          <i class="fas fa-sync-alt mr-2"></i>データ更新
        </button>
      </div>
    </div>

    <!-- Today's Students List -->
    <div class="bg-white rounded-lg shadow-md p-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-list mr-2"></i>
        本日レッスンの生徒様一覧
      </h2>
      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">学籍番号</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">生徒名</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">担任Tutor</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">時間</th>
              <th class="px-3 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">キャラ名</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">テキスト種別</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン進捗</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">継続月数</th>
              <th class="px-2 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">リザルト総合</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">欠席回数</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">Meet</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">前回情報</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">リンク</th>
              <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン報告</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            ${renderTodayStudentRows(dayStudents, displayDate, monthlyExtensionTargets)}
          </tbody>
        </table>
      </div>
    </div>
  `;
  
  // Set tutor filter value to current selection
  const selectElement = document.getElementById('tutor-filter-today');
  if (selectElement) {
    selectElement.value = selectedTutor;
    console.log('Set select element value to:', selectedTutor);
    
    // Add event listener for filter changes
    selectElement.addEventListener('change', async (e) => {
      console.log('Filter changed to:', e.target.value);
      await filterByTutor(e.target.value);
    });
  }
}

// Render today's student rows
// Get lesson report button based on submission status
function getLessonReportButton(studentId, lessonDate, studentName, tutorName) {
  const portal = globalThis.document?.querySelector?.('meta[name="tutor-portal-url"]')?.content;
  const reportKey = `${studentId}-${lessonDate}`;
  const hasReport = lessonReportStatus[reportKey];
  
  const attribute = value => escapeHtml(String(value ?? '')).replace(/"/g, '&quot;');
  const reportAttributes = `data-report-prepare-action="open" data-report-student-id="${attribute(studentId)}" data-report-date="${attribute(lessonDate)}" data-report-student-name="${attribute(studentName)}" data-report-tutor-name="${attribute(tutorName)}"`;
  if (portal) return `<div class="flex gap-2 items-center">
    <a class="px-3 py-1 bg-blue-600 text-white text-xs rounded" href="${attribute(portal)}" target="_blank" rel="noopener noreferrer">Tutorポータル</a>
    <button ${reportAttributes} class="px-3 py-1 bg-green-600 text-white text-xs rounded">手動報告</button></div>`;

  if (hasReport) {
    // 提出済み - 青色で表示
    return `
      <button ${reportAttributes}
              class="px-3 py-1 bg-blue-600 text-white text-xs font-semibold rounded hover:bg-blue-700 transition"
              title="提出済み（クリックで編集可能）">
        <i class="fas fa-check-circle mr-1"></i>提出済み
      </button>
    `;
  } else {
    // 未提出 - 緑色で表示
    return `
      <button ${reportAttributes}
              class="px-3 py-1 bg-green-600 text-white text-xs font-semibold rounded hover:bg-green-700 transition">
        <i class="fas fa-clipboard-check mr-1"></i>報告
      </button>
    `;
  }
}

// Check if this is the first lesson of the current month for the student
function isFirstLessonOfMonth(studentId, currentDate) {
  const studentLessonDates = lessonDates[studentId] || [];
  const currentMonth = currentDate.getMonth() + 1;
  const currentYear = currentDate.getFullYear();
  const currentDay = currentDate.getDate();
  
  // Count lessons in current month up to and including current date
  let lessonCountThisMonth = 0;
  
  for (const lessonInfo of studentLessonDates) {
    const lessonDate = lessonInfo.date;
    const lessonMonth = lessonDate.getMonth() + 1;
    const lessonYear = lessonDate.getFullYear();
    const lessonDay = lessonDate.getDate();
    
    // Same year and month
    if (lessonYear === currentYear && lessonMonth === currentMonth) {
      // Count lessons up to and including current date
      if (lessonDay <= currentDay) {
        lessonCountThisMonth++;
      }
    }
  }
  
  return lessonCountThisMonth === 1;
}

function renderTodayExtensionTargets(studentId, targets) {
  if (targets === null) return '<span class="text-xs text-gray-500">今月の審査・ヒアリング対象情報未取得</span>';
  return ['examination', 'hearing'].map(kind => {
    const rounds = (targets.get(studentId)?.[kind] || []).filter(n => Number.isInteger(n) && n >= 1 && n <= 10);
    return rounds.length ? `<span class="inline-flex px-2 py-1 text-xs font-bold rounded-full ${kind === 'examination' ? 'bg-purple-100 text-purple-800' : 'bg-orange-100 text-orange-800'}">今月${kind === 'examination' ? '延長審査' : 'ヒアリング'}対象（${rounds.join('・')}回目）</span>` : '';
  }).join('');
}

function renderTodayStudentRows(dayStudents, displayDate, monthlyExtensionTargets = null) {
  if (dayStudents.length === 0) {
    return `
      <tr>
        <td colspan="14" class="px-4 py-8 text-center text-gray-500">
          <i class="fas fa-calendar-times text-4xl mb-2"></i>
          <p>この日のレッスンはありません</p>
        </td>
      </tr>
    `;
  }

  return dayStudents.map(student => {
    // Use pre-fetched Notion URL from cache
    const notionUrl = studentDisplayLink(student.notion_url ||
      (!student.customer_link_mode && student.notion_page_id ? `https://www.notion.so/${student.notion_page_id.replace(/-/g, '')}` : null));
    
    // Discord URL
    const discordUrl = studentDisplayLink(student.discord_url);
    const youtubeUrl = studentDisplayLink(formatYouTubeUrl(student.youtube_channel_id));
    const xUrl = studentDisplayLink(formatXUrl(student.x_account_id));
    
    // Result overall
    const resultOverall = student.result_overall || '-';
    const resultOverallColor = getResultOverallColor(resultOverall);
    
    // Absence count
    const absenceCount = student.absence_count || 0;
    const absenceColorClass = absenceCount > 3 ? 'text-red-600 font-bold' : absenceCount > 0 ? 'text-orange-600' : 'text-gray-600';
    
    // Lesson start date and continued months
    const suspensionMonths = student.suspension_months || 0;
    const continuedMonths = student.lesson_start_date ? calculateContinuedMonths(student.lesson_start_date, suspensionMonths) : 0;
    
    // Get Meet link and time for display date's lesson
    const studentLessonDates = lessonDates[student.student_id] || [];
    const displayDay = displayDate.getDate();
    const displayMonth = displayDate.getMonth() + 1;
    const dateFormatted = `${displayMonth}/${displayDay}`;
    const dayLesson = studentLessonDates.find(d => d.formatted === dateFormatted);
    const meetLink = studentDisplayLink(dayLesson?.meet_link);
    const lessonTime = dayLesson?.time || null;
    
    // Format date for API (YYYY-MM-DD)
    const lessonDateStr = `${displayDate.getFullYear()}-${String(displayMonth).padStart(2, '0')}-${String(displayDay).padStart(2, '0')}`;
    
    // Check if this is the first lesson of the month
    const isFirstLesson = isFirstLessonOfMonth(student.student_id, displayDate);
    
    return `
      <tr class="hover:bg-gray-50 ${isFirstLesson ? 'bg-yellow-50' : ''}">
        <td class="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">${studentDisplayText(student.student_id || '-')}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">
          <div class="flex items-center gap-2">
            <span>${studentDisplayText(student.name || '-')}</span>
            ${renderTodayExtensionTargets(student.student_id, monthlyExtensionTargets)}
            ${isFirstLesson ? `
              <span class="inline-flex items-center px-2 py-1 text-xs font-bold rounded-full bg-gradient-to-r from-yellow-400 to-orange-500 text-white shadow-lg animate-pulse">
                <i class="fas fa-star mr-1"></i>本日リザルトお伝え
              </span>
            ` : ''}
          </div>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${studentDisplayText(getTutorDisplayName(student.homeroom_tutor))}</td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center font-semibold text-green-600">${studentDisplayText(lessonTime || '-')}</td>
        <td class="px-3 py-3 text-sm text-gray-600" style="max-width: 100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${studentDisplayAttribute(student.character_name || '-')}">${studentDisplayText(student.character_name || '-')}</td>
        <td class="px-3 py-3 whitespace-nowrap text-center">${renderStudentTextTypeBadge(student.text_type)}</td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center font-semibold ${getLessonProgressClass(student.lesson_progress)}">${studentDisplayText(getLessonProgressDisplay(student.lesson_progress))}</td>
        <td class="px-2 py-3 whitespace-nowrap text-sm text-center font-semibold text-blue-600">${studentDisplayText(continuedMonths)}ヶ月</td>
        <td class="px-2 py-3 whitespace-nowrap text-sm text-center font-semibold ${resultOverallColor}">${studentDisplayText(resultOverall)}</td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center font-semibold ${absenceColorClass}">${studentDisplayText(absenceCount)}回</td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          ${meetLink ? `<a href="${meetLink}" target="_blank" rel="noopener noreferrer" class="inline-flex items-center px-3 py-1 bg-blue-600 text-white text-xs font-semibold rounded hover:bg-blue-700 transition" title="Google Meetを開く"><i class="fas fa-video mr-1"></i>Meet</a>` : '<span class="text-gray-400 text-xs">-</span>'}
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          <button
            data-previous-targets-action="open" data-student-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}" data-lesson-date="${escapeHtml(lessonDateStr).replace(/"/g, '&quot;')}"
            class="inline-flex items-center px-3 py-1 bg-teal-600 text-white text-xs font-semibold rounded hover:bg-teal-700 transition"
            title="前回の悩みと小目標を表示"
          >
            <i class="fas fa-history mr-1"></i>確認
          </button>
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          <div class="flex gap-2 justify-center">
            ${notionUrl ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-blue-600 transition" title="${student.customer_link_mode ? '顧客管理' : 'Notion'}ページを開く"><i class="fas fa-file-alt text-lg"></i></a>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-lg"></i></span>'}
            ${discordUrl ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-indigo-600 transition" title="Discordを開く"><i class="fab fa-discord text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-discord text-lg"></i></span>'}
            ${youtubeUrl ? `<a href="${youtubeUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-red-600 transition" title="YouTubeチャンネルを開く"><i class="fab fa-youtube text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-youtube text-lg"></i></span>'}
            ${xUrl ? `<a href="${xUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-black transition" title="X (Twitter)アカウントを開く"><i class="fab fa-twitter text-lg"></i></a>` : '<span class="text-gray-300"><i class="fab fa-twitter text-lg"></i></span>'}
            ${student.student_id ? `<a href="https://vtuber-school-evaluation.onrender.com/evaluation-detail?studentId=${encodeURIComponent(student.student_id)}&amp;month=${encodeURIComponent(getPreviousMonth())}" target="_blank" rel="noopener noreferrer" class="text-gray-600 hover:text-orange-600 transition" title="リザルトシステムを開く"><i class="fas fa-chart-bar text-lg"></i></a>` : '<span class="text-gray-300"><i class="fas fa-chart-bar text-lg"></i></span>'}
            ${student.student_id ? `<button data-minutes-read-action="open-student" data-minutes-student-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}" data-minutes-student-name="${escapeHtml(student.name||'').replace(/"/g, '&quot;')}" class="text-gray-600 hover:text-teal-600 transition" title="議事録"><i class="fas fa-file-alt text-lg"></i></button>` : '<span class="text-gray-300"><i class="fas fa-file-alt text-lg"></i></span>'}
          </div>
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          ${getLessonReportButton(student.student_id, lessonDateStr, student.name, student.homeroom_tutor)}
        </td>
      </tr>
    `;
  }).join('');
}

async function showPreviousLessonTargets(studentId, lessonDate) {
  const root = document.getElementById('content');
  const student = students.find(item => item.student_id === studentId);
  const displayDate = new Date(currentLessonDate);
  const dateKey = `${displayDate.getFullYear()}-${String(displayDate.getMonth() + 1).padStart(2, '0')}-${String(displayDate.getDate()).padStart(2, '0')}`;
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
      currentPage !== 'today' || !student || lessonDate !== dateKey) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role, tutor = selectedTutor;
  const dateValue = displayDate.getTime(), studentName = student.name || studentId;
  document.getElementById('previous-lesson-targets-modal')?.remove();

  const modal = document.createElement('div');
  modal.id = 'previous-lesson-targets-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4';
  modal.onclick = closePreviousLessonTargetsModal;
  modal.innerHTML = `
    <div class="bg-white rounded-xl shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
      <div class="p-5 border-b border-gray-200 flex items-center justify-between sticky top-0 bg-white">
        <div>
          <h3 class="text-xl font-bold text-gray-800">
            <i class="fas fa-history mr-2 text-teal-600"></i>前回の悩み・小目標
          </h3>
          <p class="text-sm text-gray-500 mt-1">${escapeHtml(studentName)} 様</p>
        </div>
        <button data-previous-targets-action="close" class="text-gray-500 hover:text-gray-700" aria-label="閉じる">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <div id="previous-lesson-targets-content" class="p-6 text-center text-gray-500">
        <i class="fas fa-spinner fa-spin text-2xl text-teal-600"></i>
        <p class="mt-2">前回の議事録を確認しています...</p>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
  const target = document.getElementById('previous-lesson-targets-content');
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'today' && selectedTutor === tutor && new Date(currentLessonDate).getTime() === dateValue &&
    document.getElementById('content') === root && students.includes(student) && student.student_id === studentId && (student.name || studentId) === studentName &&
    document.getElementById('previous-lesson-targets-modal') === modal && document.body.contains(modal) &&
    document.getElementById('previous-lesson-targets-content') === target && modal.contains(target);

  try {
    const response = await axios.get(
      `${API_BASE}/api/minutes/previous-context/${encodeURIComponent(studentId)}`,
      { params: { beforeDate: lessonDate }, headers: { Authorization: `Bearer ${token}` } }
    );
    if (!current()) return;
    const data = response.data.data;
    const content = target;
    if (!content) return;

    if (!data.hasPreviousMinutes) {
      content.innerHTML = `
        <div class="py-6">
          <i class="fas fa-file-alt text-4xl text-gray-300"></i>
          <p class="mt-3 text-gray-600">このレッスンより前の議事録はありません。</p>
        </div>
      `;
      return;
    }

    const renderTarget = (label, icon, value, colorClass) => `
      <div class="border border-gray-200 rounded-lg p-4 text-left">
        <h4 class="font-semibold text-gray-700 mb-3">
          <i class="fas ${icon} mr-2 ${colorClass}"></i>${label}
        </h4>
        ${value
          ? `<p class="text-gray-900 whitespace-pre-wrap break-words">${escapeHtml(value)}</p>`
          : '<p class="text-gray-400">記録なし</p>'}
      </div>
    `;

    content.innerHTML = `
      <p class="text-sm text-gray-500 text-left mb-4">
        参照した議事録のレッスン日：<span class="font-semibold text-gray-700">${escapeHtml(data.previousLessonDate)}</span>
      </p>
      <div class="grid grid-cols-1 gap-4">
        ${renderTarget('前回の悩み', 'fa-cloud', data.anxietyContent, 'text-blue-500')}
        ${renderTarget('前回の小目標', 'fa-bullseye', data.smallGoal, 'text-orange-500')}
      </div>
    `;
  } catch (error) {
    if (!current()) return;
    console.error('前回の悩み・小目標取得エラー');
    const content = target;
    if (content) {
      content.innerHTML = `
        <div class="py-6 text-red-600">
          <i class="fas fa-exclamation-circle text-3xl"></i>
          <p class="mt-3">前回情報の取得に失敗しました</p>
        </div>
      `;
    }
  }
}

function closePreviousLessonTargetsModal(event) {
  if (event && event.target !== event.currentTarget) return;
  document.getElementById('previous-lesson-targets-modal')?.remove();
}

// ===== Column Filter and Sort Functions =====

let currentFilterColumn = null;

// Toggle sort for a column
function toggleSort(column) {
  if (sortColumn === column) {
    // Toggle direction
    sortDirection = sortDirection === 'asc' ? 'desc' : 'asc';
  } else {
    // Set new column
    sortColumn = column;
    sortDirection = 'asc';
  }
  renderApp();
}

// Toggle filter modal for a column
function toggleFilter(column) {
  currentFilterColumn = column;
  const modal = document.getElementById('filter-modal');
  const title = document.getElementById('filter-modal-title');
  const content = document.getElementById('filter-modal-content');
  
  // Get column display name
  const columnNames = {
    'student_id': '学籍番号',
    'name': '生徒名',
    'status': 'ステータス',
    'contract_plan': '契約プラン',
    'character_name': 'キャラ名',
    'homeroom_tutor': '担任Tutor',
    'result_overall': 'リザルト総合'
  };
  
  title.textContent = `${columnNames[column] || column}でフィルター`;
  
  // Temporarily remove this column's filter to get all available values
  const savedFilter = columnFilters[column];
  delete columnFilters[column];
  
  // Get unique values for this column
  const filtered = getFilteredStudents();
  const uniqueValues = [...new Set(filtered.map(s => {
    let value = s[column];
    // Convert homeroom_tutor to display name
    if (column === 'homeroom_tutor') {
      value = getTutorDisplayName(value);
    }
    return value;
  }).filter(v => v))].sort();
  
  // Restore the filter
  if (savedFilter) {
    columnFilters[column] = savedFilter;
  }
  
  // Values are text in labels, but quoted attributes also need quote escaping.
  const escapeFilterAttribute = value => escapeHtml(String(value ?? '')).replace(/"/g, '&quot;');
  // Generate filter options
  const currentFilter = columnFilters[column];
  content.innerHTML = `
    <!-- Search input -->
    <div class="mb-3">
      <input 
        type="text" 
        id="filter-search-input" 
        placeholder="検索または入力..." 
        value="${escapeFilterAttribute(currentFilter && currentFilter !== 'all' ? currentFilter : '')}"
        class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
        data-student-filter-search
      >
    </div>
    
    <!-- Filter options -->
    <div id="filter-options-list" class="space-y-2 max-h-72 overflow-y-auto border-t pt-2">
      <label class="flex items-center gap-2 p-2 hover:bg-gray-50 rounded cursor-pointer">
        <input type="radio" name="filter-value" value="all" ${!currentFilter || currentFilter === 'all' ? 'checked' : ''} class="text-blue-600" data-student-filter-choice="">
        <span class="text-sm text-gray-700">すべて表示</span>
      </label>
      ${uniqueValues.map(value => `
        <label class="flex items-center gap-2 p-2 hover:bg-gray-50 rounded cursor-pointer" data-filter-option="${escapeFilterAttribute(value)}">
          <input type="radio" name="filter-value" value="${escapeFilterAttribute(value)}" ${currentFilter === value ? 'checked' : ''} class="text-blue-600" data-student-filter-choice="${escapeFilterAttribute(value)}">
          <span class="text-sm text-gray-700">${escapeHtml(value)}</span>
        </label>
      `).join('')}
    </div>
  `;
  
  modal.classList.remove('hidden');
  
  // Focus on search input
  setTimeout(() => {
    document.getElementById('filter-search-input')?.focus();
  }, 100);
}

// Close filter modal
function closeFilterModal() {
  const modal = document.getElementById('filter-modal');
  modal.classList.add('hidden');
  currentFilterColumn = null;
}

// Apply filter
function applyFilter() {
  // Get value from search input or selected radio
  const searchInput = document.getElementById('filter-search-input')?.value.trim();
  const selectedValue = document.querySelector('input[name="filter-value"]:checked')?.value;
  
  // Prefer search input if it has a value, otherwise use selected radio
  const filterValue = searchInput || selectedValue;
  
  if (currentFilterColumn && filterValue) {
    if (filterValue === 'all' || filterValue === '') {
      delete columnFilters[currentFilterColumn];
    } else {
      // Convert display name back to notion_name for homeroom_tutor
      if (currentFilterColumn === 'homeroom_tutor') {
        const tutor = tutors.find(t => getTutorDisplayName(t.notion_name) === filterValue);
        columnFilters[currentFilterColumn] = tutor ? tutor.notion_name : filterValue;
      } else {
        columnFilters[currentFilterColumn] = filterValue;
      }
    }
  }
  
  closeFilterModal();
  renderApp();
}

// Clear filter for current column
function clearFilter() {
  if (currentFilterColumn) {
    delete columnFilters[currentFilterColumn];
  }
  closeFilterModal();
  renderApp();
}

// Clear all filters and sort
function clearAllFilters() {
  columnFilters = {};
  sortColumn = null;
  sortDirection = 'asc';
  studentSearchQuery = '';
  renderApp();
}

/**
 * 予約管理ページの生徒テーブルbodyだけを再描画する（API呼び出しなし）
 * 検索欄の入力時に呼ばれる
 */
function renderStudentTable() {
  const tbody = document.getElementById('student-table-body');
  if (!tbody) {
    // tbodyが見つからない場合（まだページが描画されていない）は何もしない
    return;
  }
  tbody.innerHTML = renderStudentRows();
}

/**
 * 生徒管理ページのカード一覧部分だけを再描画する（API呼び出しなし）
 * 検索欄の入力時に呼ばれる
 */
function renderStudentsCards() {
  const container = document.getElementById('students-cards-container');
  if (!container) return;
  container.innerHTML = renderStudentRowsSimple();
}

// Filter options based on search input
function filterOptions() {
  const searchInput = document.getElementById('filter-search-input');
  const searchValue = searchInput?.value.toLowerCase().trim() || '';
  const optionsList = document.querySelectorAll('[data-filter-option]');
  
  optionsList.forEach(option => {
    const optionText = option.getAttribute('data-filter-option').toLowerCase();
    if (optionText.includes(searchValue)) {
      option.style.display = '';
    } else {
      option.style.display = 'none';
    }
  });
}

// Update search input when radio is selected
function updateSearchInput(value) {
  const searchInput = document.getElementById('filter-search-input');
  if (searchInput) {
    searchInput.value = value;
  }
}

// Calculate tutor's lesson progress status
function getTutorLessonProgressStatus(tutorNotionName) {
  // Use the booking-rate population.
  const activeStudents = getSatisfactionActiveStudents({ notion_name: tutorNotionName });
  
  if (activeStudents.length === 0) {
    return { color: 'bg-gray-200', count: 0, slow: 0, verySlow: 0 };
  }
  
  // Count students by progress status
  let normalCount = 0;
  let slowCount = 0;
  let verySlowCount = 0;
  
  activeStudents.forEach(student => {
    const lessonProgress = student.lesson_progress || 0;
    const suspensionMonths = student.suspension_months || 0;
    const continuedMonths = student.lesson_start_date 
      ? calculateContinuedMonths(student.lesson_start_date, suspensionMonths)
      : 0;
    
    if (continuedMonths > 0 && lessonProgress > 0) {
      const expectedProgress = continuedMonths * 2;
      const progressRate = lessonProgress / expectedProgress;
      
      if (progressRate >= 0.7) {
        normalCount++;
      } else if (progressRate >= 0.4) {
        slowCount++;
      } else {
        verySlowCount++;
      }
    }
  });
  
  const totalCount = activeStudents.length;
  const slowRate = (slowCount / totalCount) * 100;
  const verySlowRate = (verySlowCount / totalCount) * 100;
  const combinedRate = ((slowCount + verySlowCount) / totalCount) * 100;
  
  // Determine color based on criteria
  let color = 'bg-blue-500'; // Default: blue
  
  // Red criteria
  if (
    slowRate >= 70 ||
    verySlowRate >= 50 ||
    combinedRate >= 80
  ) {
    color = 'bg-red-500';
  }
  // Yellow criteria
  else if (
    slowRate >= 50 ||
    verySlowRate >= 20 ||
    combinedRate >= 50
  ) {
    color = 'bg-yellow-500';
  }
  
  return {
    color: color,
    count: totalCount,
    normal: normalCount,
    slow: slowCount,
    verySlow: verySlowCount,
    slowRate: slowRate.toFixed(1),
    verySlowRate: verySlowRate.toFixed(1),
    combinedRate: combinedRate.toFixed(1)
  };
}

// ==================== Helper Tutor Request Feature ====================

// Global variables for helper request
let helperRequestData = {
  selectedDate: null,
  selectedLesson: null,
  reason: '',
  notes: '',
  deadline: null
};

// Open helper request modal - Step 1: Date selection
function openHelperRequestModal() {
  const modal = document.createElement('div');
  modal.id = 'helper-request-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 overflow-y-auto';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full mx-4 my-8">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-hand-paper mr-2 text-orange-600"></i>助っ人Tutor依頼
        </h2>
        <button data-helper-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <div class="p-6">
        <div class="mb-6">
          <label class="block text-sm font-medium text-gray-700 mb-2">
            レッスン日を選択してください
          </label>
          <input type="date" id="helper-date-input" 
            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent"
            data-helper-prepare-date>
        </div>
        <div id="lessons-list-container" class="hidden">
          <div class="mb-4">
            <label class="block text-sm font-medium text-gray-700 mb-2">
              生徒名で検索
            </label>
            <input type="text" id="lesson-search-input" 
              placeholder="生徒名を入力..."
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent"
              data-helper-prepare-search>
          </div>
          <div class="mb-4">
            <h3 class="text-lg font-semibold text-gray-800 mb-3">レッスン一覧</h3>
            <div id="lessons-list" class="max-h-96 overflow-y-auto border border-gray-200 rounded-lg">
              <!-- Lessons will be loaded here -->
            </div>
          </div>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
}

// Close helper request modal
function closeHelperRequestModal() {
  const modal = document.getElementById('helper-request-modal');
  if (modal) {
    modal.remove();
  }
  // Reset data
  helperRequestData = {
    selectedDate: null,
    selectedLesson: null,
    reason: '',
    notes: '',
    deadline: null
  };
}

// Load lessons for selected date
async function loadLessonsForDate() {
  const dateInput = document.getElementById('helper-date-input');
  const selectedDate = dateInput.value;
  
  if (!selectedDate) return;
  
  helperRequestData.selectedDate = selectedDate;
  
  // Show lessons list container
  const container = document.getElementById('lessons-list-container');
  container.classList.remove('hidden');
  
  // Extract year and month from selected date
  const [year, month, day] = selectedDate.split('-');
  
  // Load lesson dates for the selected month if not already loaded
  try {
    console.log(`Loading lesson dates for ${year}/${month}`);
    const res = await axios.get(`${API_BASE}/api/lessons/month/${year}/${parseInt(month)}`);
    
    console.log(`API Response: ${res.data.data.length} lessons found`);
    
    // Update lessonDates with the selected month's data
    res.data.data.forEach(lesson => {
      if (!lessonDates[lesson.student_id]) {
        lessonDates[lesson.student_id] = [];
      }
      
      // Parse UTC date from database
      const dateStr = lesson.lesson_date.split('T')[0];
      const [yearStr, monthStr, dayStr] = dateStr.split('-');
      const formatted = `${parseInt(monthStr)}/${parseInt(dayStr)}`;
      
      // Check if this date is already in lessonDates
      const existsInDates = lessonDates[lesson.student_id].some(d => d.formatted === formatted);
      if (!existsInDates) {
        lessonDates[lesson.student_id].push({
          date: new Date(lesson.lesson_date),
          formatted: formatted
        });
      }
    });
    
    console.log(`Loaded ${res.data.data.length} lessons for ${year}/${month}`);
  } catch (error) {
    console.error('Error loading lesson dates');
  }
  
  // Filter students who have lessons on this date
  const formattedSelectedDate = `${parseInt(month)}/${parseInt(day)}`;
  
  console.log('Selected date:', selectedDate, 'Formatted:', formattedSelectedDate);
  console.log('Total students:', students.length);
  console.log('Students with lesson dates:', Object.keys(lessonDates).length);
  
  const lessonsOnDate = students.filter(student => {
    const lessonDatesArray = lessonDates[student.student_id];
    if (!lessonDatesArray || !Array.isArray(lessonDatesArray)) return false;
    
    // Check if any lesson date matches the selected date
    const hasLesson = lessonDatesArray.some(lessonDate => {
      return lessonDate.formatted === formattedSelectedDate;
    });
    
    return hasLesson;
  });
  
  console.log(`Found ${lessonsOnDate.length} students with lessons on ${formattedSelectedDate}`);
  
  // Display lessons
  displayLessonsList(lessonsOnDate);
}

// Display lessons list
function displayLessonsList(lessons) {
  const listContainer = document.getElementById('lessons-list');
  
  if (lessons.length === 0) {
    listContainer.innerHTML = `
      <div class="p-6 text-center text-gray-500">
        <i class="fas fa-info-circle text-3xl mb-2"></i>
        <p>この日のレッスンはありません</p>
      </div>
    `;
    return;
  }
  
  listContainer.innerHTML = lessons.map(student => {
    const notionUrl = student.customer_link_mode ? student.notion_url : cachedNotionUrls[student.student_id] || `https://www.notion.so/${student.page_id?.replace(/-/g, '')}`;
    return `
      <div class="lesson-item p-4 border-b border-gray-200 hover:bg-gray-50 cursor-pointer transition"
        data-helper-prepare-action="select" data-helper-student-id="${escapeHtml(student.student_id).replace(/"/g, '&quot;')}">
        <div class="flex justify-between items-start">
          <div>
            <div class="font-semibold text-gray-800">${escapeHtml(student.name)}</div>
            <div class="text-sm text-gray-600">学籍番号: ${escapeHtml(student.student_id)}</div>
            <div class="text-sm text-gray-600">担任Tutor: ${escapeHtml(getTutorDisplayName(student.homeroom_tutor))}</div>
            <div class="text-sm text-gray-600">レッスン進捗: ${student.lesson_progress === 'Proプラン' ? 'Proプラン' : (student.lesson_progress ? `${student.lesson_progress}回` : '0回')}</div>
          </div>
          <div class="flex gap-2">
            ${notionUrl ? `<a href="${escapeHtml(notionUrl).replace(/"/g, '&quot;')}" target="_blank" data-helper-prepare-link
              class="text-blue-600 hover:text-blue-800">
              <i class="fas fa-external-link-alt"></i>
            </a>` : ''}
          </div>
        </div>
      </div>
    `;
  }).join('');
}

// Filter lessons by search input
function filterLessons() {
  const searchInput = document.getElementById('lesson-search-input');
  const searchTerm = searchInput.value.toLowerCase();
  
  // Convert selectedDate (YYYY-MM-DD) to M/D format for comparison
  const [year, month, day] = helperRequestData.selectedDate.split('-');
  const formattedSelectedDate = `${parseInt(month)}/${parseInt(day)}`;
  
  const lessonsOnDate = students.filter(student => {
    const lessonDatesArray = lessonDates[student.student_id];
    if (!lessonDatesArray || !Array.isArray(lessonDatesArray)) return false;
    
    // Check if any lesson date matches the selected date
    const hasDate = lessonDatesArray.some(lessonDate => {
      return lessonDate.formatted === formattedSelectedDate;
    });
    
    const matchesSearch = !searchTerm || student.name.toLowerCase().includes(searchTerm);
    
    return hasDate && matchesSearch;
  });
  
  displayLessonsList(lessonsOnDate);
}

// Select a lesson and proceed to form input
function selectLesson(studentId) {
  const student = students.find(s => s.student_id === studentId);
  if (!student) return;
  
  helperRequestData.selectedLesson = student;
  
  // Show form input modal (time will be manually entered)
  showHelperRequestForm();
}

// Show helper request form (Step 2: Reason, Notes, Deadline)
function showHelperRequestForm() {
  const student = helperRequestData.selectedLesson;
  const notionUrl = student.customer_link_mode ? student.notion_url : cachedNotionUrls[student.student_id] || `https://www.notion.so/${student.page_id?.replace(/-/g, '')}`;
  
  const modal = document.getElementById('helper-request-modal');
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full mx-4 my-8">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-hand-paper mr-2 text-orange-600"></i>助っ人Tutor依頼 - 詳細入力
        </h2>
        <button data-helper-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <div class="p-6">
        <div class="bg-blue-50 p-4 rounded-lg mb-6">
          <h3 class="font-semibold text-gray-800 mb-2">選択されたレッスン</h3>
          <div class="text-sm">
            <p><span class="font-medium">レッスン日:</span> ${escapeHtml(helperRequestData.selectedDate)}</p>
            <p><span class="font-medium">生徒名:</span> ${escapeHtml(student.name)}</p>
            <p><span class="font-medium">学籍番号:</span> ${escapeHtml(student.student_id)}</p>
            <p><span class="font-medium">担任Tutor:</span> ${escapeHtml(getTutorDisplayName(student.homeroom_tutor))}</p>
            <p><span class="font-medium">レッスン進捗:</span> ${student.lesson_progress === 'Proプラン' ? 'Proプラン' : (student.lesson_progress ? `${student.lesson_progress}回` : '0回')}</p>
          </div>
        </div>
        
        <div class="space-y-4">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              レッスン時間 <span class="text-red-500">*</span>
            </label>
            <input type="time" id="helper-lesson-time-input"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent"
              placeholder="例：10:00">
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              依頼理由 <span class="text-red-500">*</span>
            </label>
            <textarea id="helper-reason-input" 
              rows="3"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent"
              placeholder="例：体調不良のため欠席"></textarea>
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              備考
            </label>
            <textarea id="helper-notes-input" 
              rows="3"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent"
              placeholder="その他の情報があれば入力してください"></textarea>
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              依頼期限 <span class="text-red-500">*</span>
            </label>
            <input type="datetime-local" id="helper-deadline-input"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500 focus:border-transparent">
          </div>
        </div>
        
        <div class="mt-6 flex gap-3 justify-end">
          <button data-helper-prepare-action="confirm"
            class="px-6 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 transition">
            <i class="fas fa-check mr-2"></i>確認画面へ
          </button>
          <button data-helper-prepare-action="close"
            class="px-6 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400 transition">
            <i class="fas fa-times mr-2"></i>キャンセル
          </button>
        </div>
      </div>
    </div>
  `;
}

// Show confirmation screen (Step 3: Confirmation)
function showHelperRequestConfirmation() {
  const lessonTime = document.getElementById('helper-lesson-time-input').value.trim();
  const reason = document.getElementById('helper-reason-input').value.trim();
  const notes = document.getElementById('helper-notes-input').value.trim();
  const deadline = document.getElementById('helper-deadline-input').value;
  
  // Validation
  if (!lessonTime) {
    alert('レッスン時間を入力してください');
    return;
  }
  
  if (!reason) {
    alert('依頼理由を入力してください');
    return;
  }
  
  if (!deadline) {
    alert('依頼期限を入力してください');
    return;
  }
  
  helperRequestData.lessonTime = lessonTime;
  helperRequestData.reason = reason;
  helperRequestData.notes = notes;
  helperRequestData.deadline = deadline;
  
  // Format lesson time as "17時～"
  const [hours, minutes] = lessonTime.split(':');
  const formattedTime = `${parseInt(hours)}時～`;
  
  const student = helperRequestData.selectedLesson;
  const notionUrl = student.customer_link_mode ? student.notion_url : cachedNotionUrls[student.student_id] || `https://www.notion.so/${student.page_id?.replace(/-/g, '')}`;
  const formattedDeadline = new Date(deadline).toLocaleString('ja-JP');
  
  const modal = document.getElementById('helper-request-modal');
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full mx-4 my-8">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-hand-paper mr-2 text-orange-600"></i>助っ人Tutor依頼 - 確認
        </h2>
        <button data-helper-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <div class="p-6">
        <div class="bg-gray-50 p-6 rounded-lg mb-6 space-y-3">
          <h3 class="font-bold text-lg text-gray-800 mb-4">依頼内容の確認</h3>
          
          <div class="grid grid-cols-2 gap-4">
            <div>
              <p class="text-sm text-gray-600">レッスン日</p>
              <p class="font-semibold">${escapeHtml(helperRequestData.selectedDate)}</p>
            </div>
            <div>
              <p class="text-sm text-gray-600">レッスン時間</p>
              <p class="font-semibold">${formattedTime}</p>
            </div>
          </div>
          
          <div class="grid grid-cols-2 gap-4">
            <div>
              <p class="text-sm text-gray-600">生徒名</p>
              <p class="font-semibold">${escapeHtml(student.name)}</p>
            </div>
            <div>
              <p class="text-sm text-gray-600">学籍番号</p>
              <p class="font-semibold">${escapeHtml(student.student_id)}</p>
            </div>
          </div>
          
          <div>
            <p class="text-sm text-gray-600">${student.customer_link_mode ? '顧客管理' : 'Notion'}ページURL</p>
            ${notionUrl ? `<a href="${escapeHtml(notionUrl).replace(/"/g, '&quot;')}" target="_blank" class="text-blue-600 hover:underline break-all">
              ${escapeHtml(notionUrl)}
            </a>` : '未設定'}
          </div>
          
          <div class="grid grid-cols-2 gap-4">
            <div>
              <p class="text-sm text-gray-600">依頼Tutor</p>
              <p class="font-semibold">${escapeHtml(getTutorDisplayName(student.homeroom_tutor))}</p>
            </div>
            <div>
              <p class="text-sm text-gray-600">レッスン進捗</p>
              <p class="font-semibold">${student.lesson_progress === 'Proプラン' ? 'Proプラン' : (student.lesson_progress ? `${student.lesson_progress}回` : '0回')}</p>
            </div>
          </div>
          
          <div>
            <p class="text-sm text-gray-600">依頼理由</p>
            <p class="font-semibold whitespace-pre-wrap">${escapeHtml(reason)}</p>
          </div>
          
          ${notes ? `
          <div>
            <p class="text-sm text-gray-600">備考</p>
            <p class="font-semibold whitespace-pre-wrap">${escapeHtml(notes)}</p>
          </div>
          ` : ''}
          
          <div>
            <p class="text-sm text-gray-600">依頼期限</p>
            <p class="font-semibold text-red-600">${formattedDeadline}</p>
          </div>
        </div>
        
        <div class="bg-yellow-50 border-l-4 border-yellow-400 p-4 mb-6">
          <p class="text-sm text-yellow-800">
            <i class="fas fa-exclamation-triangle mr-2"></i>
            この内容で助っ人Tutor依頼を送信します。よろしいですか？
          </p>
        </div>
        
        <div class="flex gap-3 justify-end">
          <button id="helper-request-submit" onclick="submitHelperRequest()"
            class="px-6 py-2 bg-orange-600 text-white rounded-lg hover:bg-orange-700 transition">
            <i class="fas fa-paper-plane mr-2"></i>依頼を確定する
          </button>
          <button data-helper-prepare-action="back"
            class="px-6 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400 transition">
            <i class="fas fa-arrow-left mr-2"></i>戻る
          </button>
        </div>
      </div>
    </div>
  `;
}

// Submit helper request (Step 4: Submit to API)
const helperPendingCreations = new Set();
async function submitHelperRequest() {
  const root = document.getElementById('content');
  const modal = document.getElementById('helper-request-modal');
  const button = document.getElementById('helper-request-submit');
  const draft = helperRequestData, student = draft?.selectedLesson;
  if (!root || !modal || !button || !modal.contains(button) || !document.body.contains(modal) || button.disabled ||
      !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'reservations' ||
      !student || typeof student.student_id !== 'string' || !student.student_id) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const fields = ['selectedDate', 'lessonTime', 'reason', 'notes', 'deadline'];
  const values = fields.map(key => draft[key]);
  const studentFields = ['student_id', 'name', 'homeroom_tutor', 'page_id', 'lesson_progress', 'contract_plan'];
  const studentValues = studentFields.map(key => student[key]);
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'reservations' && document.getElementById('content') === root &&
    document.getElementById('helper-request-modal') === modal && document.body.contains(modal) &&
    document.getElementById('helper-request-submit') === button && modal.contains(button) && helperRequestData === draft &&
    draft.selectedLesson === student && fields.every((key, index) => draft[key] === values[index]) &&
    studentFields.every((key, index) => student[key] === studentValues[index]);
  const key = JSON.stringify([userId, student.student_id, draft.selectedDate]);
  if (helperPendingCreations.has(key)) return;
  const notionUrl = student.customer_link_mode ? student.notion_url : cachedNotionUrls[student.student_id] || `https://www.notion.so/${student.page_id?.replace(/-/g, '')}`;
  
  // Find requesting tutor from tutors array
  const requestingTutor = tutors.find(t => t.notion_name === student.homeroom_tutor);
  
  if (!requestingTutor) {
    alert('担任Tutorの情報が見つかりません');
    return;
  }
  
  // Convert deadline to ISO string (treat as JST)
  // datetime-local returns "YYYY-MM-DDTHH:MM" in local timezone (JST)
  // We need to send it as ISO string to preserve the exact time
  const deadlineDate = new Date(draft.deadline);
  if (typeof draft.deadline !== 'string' || !draft.deadline.trim() || !Number.isFinite(deadlineDate.getTime())) { alert('依頼期限を確認してください'); return; }
  const deadlineISO = deadlineDate.toISOString();
  
  const requestData = {
    lesson_date: draft.selectedDate,
    lesson_time: draft.lessonTime,
    student_id: student.student_id,
    student_name: student.name,
    notion_url: notionUrl,
    requesting_tutor_id: requestingTutor.employee_id,
    requesting_tutor_name: requestingTutor.tutor_name,
    lesson_progress: (student.lesson_progress === 'Proプラン' || student.contract_plan === 'PROプラン')
      ? null
      : (parseInt(student.lesson_progress, 10) || 0),
    reason: draft.reason,
    notes: draft.notes || null,
    deadline: deadlineISO
  };
  
  helperPendingCreations.add(key);
  button.disabled = true;
  try {
    const response = await fetch(`${API_BASE}/api/helper-requests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(requestData)
    });
    
    const result = await response.json();
    if (!current()) return;
    if (!response.ok || !result.success) throw new Error('Helper request rejected');
    alert('助っ人Tutor依頼を送信しました！');
    closeHelperRequestModal();
  } catch {
    if (!current()) return;
    console.error('Helper request creation failed');
    alert('助っ人Tutor依頼の送信に失敗しました');
  } finally {
    helperPendingCreations.delete(key);
    if (document.getElementById('helper-request-modal') === modal && document.getElementById('helper-request-submit') === button && modal.contains(button)) button.disabled = false;
  }
}

// ==================== Helper Requests List Page ====================

let helperRequests = [];
let helperStatusFilter = 'all'; // 'all', 'pending', 'accepted', 'rescheduled'
let helperReadGeneration = 0;
let helperReadCompletion = Promise.resolve();
let helperPageGeneration = 0;
const helperPendingWrites = new Set();
function helperViewContext(pageRequired = true) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !currentUser || !['admin', 'leader', 'crew'].includes(currentUser.role) || (pageRequired && currentPage !== 'helpers')) return null;
  const state = { root, token: sessionToken, userId: currentUser.id, role: currentUser.role, page: currentPage };
  state.current = () => sessionToken === state.token && currentUser?.id === state.userId && currentUser?.role === state.role &&
    currentPage === state.page && document.getElementById('content') === root;
  return state;
}
function helperRequestForWrite(id) {
  return Number.isSafeInteger(Number(id)) && Number(id) > 0 && helperRequests.find(row => Number(row.id) === Number(id));
}

// Render helpers page
async function renderHelpersPage(parentCurrent = () => true) {
  const state = helperViewContext();
  const generation = ++helperPageGeneration;
  if (!state || !parentCurrent()) return;
  const current = () => state.current() && generation === helperPageGeneration && parentCurrent();
  document.getElementById('loading').classList.remove('hidden');
  document.getElementById('content').classList.add('hidden');
  
  // Load helper requests
  await loadHelperRequests(current);
  // Follow only already-started reads; a badge refresh must not leave the page on old cache.
  while (current()) {
    const completion = helperReadCompletion;
    await completion;
    if (helperReadCompletion === completion) break;
  }
  if (!current()) return;
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  
  const content = document.getElementById('content');
  
  content.innerHTML = `
    <div class="mb-6">
      <h1 class="text-3xl font-bold text-gray-800">
        <i class="fas fa-hands-helping mr-3 text-orange-600"></i>
        助っ人Tutor待ち一覧
      </h1>
      <p class="text-gray-600 mt-2">助っ人依頼の管理と受諾</p>
    </div>
    
    <!-- Statistics -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chart-bar mr-2"></i>統計情報
      </h2>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${renderHelperStatistics()}
      </div>
    </div>
    
    <!-- Status Filter Tabs -->
    <div class="bg-white rounded-lg shadow-md p-2 mb-6">
      <div class="flex flex-wrap gap-2">
        <button data-helper-status="all" class="px-6 py-3 rounded-lg font-semibold transition ${helperStatusFilter === 'all' ? 'bg-blue-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-list mr-2"></i>すべて
        </button>
        <button data-helper-status="pending" class="px-6 py-3 rounded-lg font-semibold transition ${helperStatusFilter === 'pending' ? 'bg-orange-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-clock mr-2"></i>待機中
        </button>
        <button data-helper-status="accepted" class="px-6 py-3 rounded-lg font-semibold transition ${helperStatusFilter === 'accepted' ? 'bg-green-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-check-circle mr-2"></i>受諾済み
        </button>
        <button data-helper-status="rescheduled" class="px-6 py-3 rounded-lg font-semibold transition ${helperStatusFilter === 'rescheduled' ? 'bg-red-600 text-white' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'}">
          <i class="fas fa-calendar-times mr-2"></i>リスケジュール
        </button>
      </div>
    </div>
    
    <!-- Helper Requests List -->
    <div class="bg-white rounded-lg shadow-md p-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-list mr-2"></i>
        ${getHelperStatusTitle()}
      </h2>
      <div id="helper-requests-list">
        ${renderHelperRequestsList()}
      </div>
    </div>
  `;
}

// Load helper requests from API
async function loadHelperRequests(parentCurrent = () => true) {
  const state = helperViewContext(false), generation = ++helperReadGeneration;
  if (!state || !parentCurrent()) return false;
  const current = () => state.current() && generation === helperReadGeneration && parentCurrent();
  let complete;
  helperReadCompletion = new Promise(resolve => { complete = resolve; });
  try {
    const res = await axios.get(`${API_BASE}/api/helper-requests`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return false;
    if (!res.data.success || !Array.isArray(res.data.data)) throw new Error('Helper read rejected');
    helperRequests = res.data.data;
    updateHelperBadge();
    return true;
  } catch {
    if (!current()) return false;
    console.error('Helper requests load failed');
    helperRequests = [];
    updateHelperBadge();
    return false;
  } finally { complete(); }
}

// Update helper requests badge count
function updateHelperBadge() {
  const badge = document.getElementById('helper-badge');
  if (!badge) return;
  
  const pendingCount = helperRequests.filter(r => r.status === 'pending').length;
  
  if (pendingCount > 0) {
    badge.textContent = pendingCount > 9 ? '9+' : pendingCount;
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

// Load extension tutor stats from API
async function loadExtensionTutorStats() {
  try {
    const res = await axios.get(`${API_BASE}/api/extensions/by-tutor`);
    extensionTutorStats = res.data.data || [];
    console.log(`Loaded ${extensionTutorStats.length} extension tutor stats`);
    
    // Set selected tutor to current user's tutor name
    if (currentTutorName) {
      selectedExtensionTutor = currentTutorName;
    }
    
    // Update extension badges
    updateExtensionBadges();
  } catch (error) {
    console.error('Error loading extension tutor stats:', error);
    extensionTutorStats = [];
    updateExtensionBadges();
  }
}

// Update extension badges count
function updateExtensionBadges() {
  const hearingBadge = document.getElementById('extension-hearing-badge');
  const examBadge = document.getElementById('extension-exam-badge');
  
  if (!hearingBadge || !examBadge) {
    console.warn('Extension badges not found in DOM');
    return;
  }
  
  // Find stats for selected tutor (or current tutor)
  const tutorName = selectedExtensionTutor || currentTutorName;
  console.log(`Updating extension badges for tutor: ${tutorName}`);
  const tutorStats = extensionTutorStats.find(t => t.tutorName === tutorName);
  
  if (tutorStats) {
    console.log(`Found stats for ${tutorName}:`, tutorStats);
    // Update hearing badge (orange)
    if (tutorStats.hearingIncompleteCount > 0) {
      hearingBadge.textContent = tutorStats.hearingIncompleteCount > 9 ? '9+' : tutorStats.hearingIncompleteCount;
      hearingBadge.classList.remove('hidden');
    } else {
      hearingBadge.classList.add('hidden');
    }
    
    // Update exam badge (red)
    if (tutorStats.examIncompleteCount > 0) {
      examBadge.textContent = tutorStats.examIncompleteCount > 9 ? '9+' : tutorStats.examIncompleteCount;
      examBadge.classList.remove('hidden');
    } else {
      examBadge.classList.add('hidden');
    }
  } else {
    // No stats found, hide badges
    console.log(`No stats found for tutor: ${tutorName}`);
    hearingBadge.classList.add('hidden');
    examBadge.classList.add('hidden');
  }
}

// Render helper statistics
function renderHelperStatistics() {
  const pending = helperRequests.filter(r => r.status === 'pending').length;
  const accepted = helperRequests.filter(r => r.status === 'accepted').length;
  const rescheduled = helperRequests.filter(r => r.status === 'rescheduled').length;
  const total = helperRequests.length;
  
  return `
    <div class="bg-blue-50 p-4 rounded-lg">
      <div class="text-sm text-blue-600 font-semibold">総依頼数</div>
      <div class="text-2xl font-bold text-blue-800 mt-1">${total}件</div>
    </div>
    <div class="bg-orange-50 p-4 rounded-lg">
      <div class="text-sm text-orange-600 font-semibold">待機中</div>
      <div class="text-2xl font-bold text-orange-800 mt-1">${pending}件</div>
    </div>
    <div class="bg-green-50 p-4 rounded-lg">
      <div class="text-sm text-green-600 font-semibold">受諾済み</div>
      <div class="text-2xl font-bold text-green-800 mt-1">${accepted}件</div>
    </div>
    <div class="bg-red-50 p-4 rounded-lg">
      <div class="text-sm text-red-600 font-semibold">リスケジュール</div>
      <div class="text-2xl font-bold text-red-800 mt-1">${rescheduled}件</div>
    </div>
  `;
}

// Get status title
function getHelperStatusTitle() {
  const titles = {
    'all': 'すべての依頼',
    'pending': '待機中の依頼',
    'accepted': '受諾済みの依頼',
    'rescheduled': 'リスケジュールされた依頼'
  };
  return titles[helperStatusFilter] || 'すべての依頼';
}

// Filter helpers by status
async function filterHelpersByStatus(status) {
  helperStatusFilter = status;
  await renderHelpersPage();
}

// Render helper requests list
function renderHelperRequestsList() {
  const text = value => escapeHtml(String(value ?? ''));
  const safeLink = value => { try { const url = new URL(String(value)); return ['http:', 'https:'].includes(url.protocol) ? text(url.href).replace(/"/g, '&quot;') : null; } catch { return null; } };
  let filteredRequests = [...helperRequests];
  
  if (helperStatusFilter !== 'all') {
    filteredRequests = helperRequests.filter(r => r.status === helperStatusFilter);
  }
  
  // Sort by created_at descending
  filteredRequests.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  
  if (filteredRequests.length === 0) {
    return `
      <div class="text-center py-12 text-gray-500">
        <i class="fas fa-inbox text-4xl mb-3"></i>
        <p>該当する依頼はありません</p>
      </div>
    `;
  }
  
  return filteredRequests.map(request => {
    const requestId = Number(request.id);
    const validId = Number.isSafeInteger(requestId) && requestId > 0;
    const notionUrl = safeLink(request.notion_url);
    const statusColor = {
      'pending': 'bg-orange-100 text-orange-800',
      'accepted': 'bg-green-100 text-green-800',
      'rescheduled': 'bg-red-100 text-red-800'
    }[request.status] || 'bg-gray-100 text-gray-800';
    
    const statusIcon = {
      'pending': 'fa-clock',
      'accepted': 'fa-check-circle',
      'rescheduled': 'fa-calendar-times'
    }[request.status] || 'fa-question-circle';
    
    const statusText = {
      'pending': '待機中',
      'accepted': '受諾済み',
      'rescheduled': 'リスケジュール'
    }[request.status] || request.status;
    
    const lessonDate = new Date(request.lesson_date).toLocaleDateString('ja-JP', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      weekday: 'short'
    });
    
    const deadline = new Date(request.deadline);
    const now = new Date();
    const isExpired = deadline < now && request.status === 'pending';
    const deadlineClass = isExpired ? 'text-red-600 font-bold' : 'text-gray-600';
    
    return `
      <div class="border border-gray-200 rounded-lg p-4 mb-4 hover:shadow-md transition">
        <div class="flex justify-between items-start mb-3">
          <div>
            <span class="inline-block px-3 py-1 rounded-full text-sm font-semibold ${statusColor}">
              <i class="fas ${statusIcon} mr-1"></i>${text(statusText)}
            </span>
            ${isExpired ? '<span class="ml-2 inline-block px-3 py-1 rounded-full text-sm font-semibold bg-red-100 text-red-800"><i class="fas fa-exclamation-triangle mr-1"></i>期限切れ</span>' : ''}
          </div>
          <div class="text-sm text-gray-500">
            依頼ID: #${text(request.id)}
          </div>
        </div>
        
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-3">
          <div>
            <div class="text-sm text-gray-600 mb-1">レッスン情報</div>
            <div class="font-semibold text-gray-800">${lessonDate}</div>
            <div class="text-sm text-gray-600">時間: ${request.lesson_time ? (() => {
              const [h, m] = request.lesson_time.split(':');
              return `${parseInt(h)}時～`;
            })() : '未設定'}</div>
          </div>
          <div>
            <div class="text-sm text-gray-600 mb-1">生徒情報</div>
            <div class="font-semibold text-gray-800">${text(request.student_name)}</div>
            <div class="text-sm text-gray-600">学籍番号: ${text(request.student_id)}</div>
            <div class="text-sm text-gray-600">進捗: ${text(request.lesson_progress)}回</div>
          </div>
        </div>
        
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-3">
          <div>
            <div class="text-sm text-gray-600 mb-1">依頼Tutor</div>
            <div class="font-semibold text-gray-800">${text(request.requesting_tutor_name || '-')}</div>
          </div>
          ${request.status === 'accepted' ? `
          <div>
            <div class="text-sm text-gray-600 mb-1">受諾Tutor</div>
            <div class="font-semibold text-green-700">${text(request.accepted_by_tutor_name || '-')}</div>
            <div class="text-sm text-gray-500">受諾日時: ${new Date(request.accepted_at).toLocaleString('ja-JP')}</div>
          </div>
          ` : ''}
        </div>
        
        <div class="mb-3">
          <div class="text-sm text-gray-600 mb-1">依頼理由</div>
          <div class="text-gray-800 whitespace-pre-wrap">${text(request.reason)}</div>
        </div>
        
        ${request.notes ? `
        <div class="mb-3">
          <div class="text-sm text-gray-600 mb-1">備考</div>
          <div class="text-gray-800 whitespace-pre-wrap">${text(request.notes)}</div>
        </div>
        ` : ''}
        
        <div class="mb-3">
          <div class="text-sm text-gray-600 mb-1">依頼期限</div>
          <div class="${deadlineClass}">${deadline.toLocaleString('ja-JP')}</div>
        </div>
        
        <div class="flex gap-2 mt-4">
          ${notionUrl ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition text-sm">
            <i class="fas fa-external-link-alt mr-2"></i>${request.customer_link_mode ? '顧客管理' : 'Notion'}で開く
          </a>` : '<span class="text-gray-400 text-sm">リンクなし</span>'}
          ${validId && request.status === 'pending' && !isExpired ? `
          <button onclick="acceptHelperRequest(${requestId})" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition text-sm">
            <i class="fas fa-check mr-2"></i>この依頼を受諾する
          </button>
          ` : ''}
          ${request.status === 'pending' && isExpired ? `
          <button disabled class="px-4 py-2 bg-gray-400 text-white rounded-lg cursor-not-allowed text-sm">
            <i class="fas fa-times mr-2"></i>期限切れのため受諾不可
          </button>
          ` : ''}
          <button ${validId ? `onclick="deleteHelperRequest(${requestId})"` : 'disabled'} class="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition text-sm">
            <i class="fas fa-trash mr-2"></i>削除
          </button>
        </div>
      </div>
    `;
  }).join('');
}

// Accept helper request
async function acceptHelperRequest(requestId) {
  const state = helperViewContext(), request = helperRequestForWrite(requestId);
  if (!state || !request || request.status !== 'pending' || helperPendingWrites.has(Number(requestId))) return;
  showTutorSelectionModal(Number(requestId));
}

// Show tutor selection modal
function showTutorSelectionModal(requestId) {
  closeTutorSelectionModal();
  const modal = document.createElement('div');
  modal.id = 'tutor-selection-modal';
  modal.dataset.helperRequestId = String(requestId);
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-md w-full mx-4">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-user-check mr-2 text-green-600"></i>受諾Tutor選択
        </h2>
        <button data-helper-selection-close class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <div class="p-6">
        <div class="mb-4">
          <label class="block text-sm font-medium text-gray-700 mb-2">
            受諾するTutorを選択してください
          </label>
          <select id="accepting-tutor-select" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
            <option value="">Tutorを選択...</option>
            ${tutors.filter(t => t.status === 'アクティブ' && t.job_type && t.job_type.includes('Tutor')).map(t => 
              `<option value="${escapeHtml(String(t.employee_id ?? '')).replace(/"/g, '&quot;')}">${escapeHtml(t.tutor_name)}</option>`
            ).join('')}
          </select>
        </div>
        
        <div class="flex gap-3 justify-end">
          <button id="helper-accept-confirm" onclick="confirmAcceptHelperRequest(${requestId})" class="px-6 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
            <i class="fas fa-check mr-2"></i>確定する
          </button>
          <button data-helper-selection-close class="px-6 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400 transition">
            <i class="fas fa-times mr-2"></i>キャンセル
          </button>
        </div>
      </div>
    </div>
  `;
  document.body.appendChild(modal);
}

// Close tutor selection modal
function closeTutorSelectionModal() {
  const modal = document.getElementById('tutor-selection-modal');
  if (modal) {
    modal.remove();
  }
}

// Confirm accept helper request
async function confirmAcceptHelperRequest(requestId) {
  const state = helperViewContext(), request = helperRequestForWrite(requestId);
  const modal = document.getElementById('tutor-selection-modal');
  const select = document.getElementById('accepting-tutor-select');
  const button = document.getElementById('helper-accept-confirm');
  if (!state || !request || request.status !== 'pending' || !modal || modal.dataset.helperRequestId !== String(Number(requestId)) ||
      !select || !button || !modal.contains(select) || !modal.contains(button) || button.disabled || helperPendingWrites.has(Number(requestId))) return;
  const tutorId = select.value;
  if (!tutorId) { alert('Tutorを選択してください'); return; }
  const tutor = tutors.find(t => t.employee_id === tutorId);
  if (!tutor) { alert('選択されたTutorが見つかりません'); return; }
  const current = () => state.current() && helperRequestForWrite(requestId) === request && document.getElementById('tutor-selection-modal') === modal &&
    document.getElementById('accepting-tutor-select') === select && document.getElementById('helper-accept-confirm') === button && select.value === tutorId;
  helperPendingWrites.add(Number(requestId)); button.disabled = true;
  try {
    const res = await axios.post(`${API_BASE}/api/helper-requests/${Number(requestId)}/accept`, {
      tutor_id: tutor.employee_id, tutor_name: tutor.tutor_name
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Helper accept rejected');
    alert('助っ人依頼を受諾しました！');
    closeTutorSelectionModal();
    await renderHelpersPage(() => state.current() && !document.getElementById('tutor-selection-modal'));
  } catch {
    if (!current()) return;
    console.error('Helper acceptance failed');
    alert('助っ人依頼の受諾に失敗しました');
  } finally {
    helperPendingWrites.delete(Number(requestId));
    if (document.getElementById('helper-accept-confirm') === button && document.getElementById('tutor-selection-modal') === modal) button.disabled = false;
  }
}

// Delete helper request
async function deleteHelperRequest(requestId) {
  const state = helperViewContext(), request = helperRequestForWrite(requestId);
  if (!state || !request || helperPendingWrites.has(Number(requestId))) return;
  const selection = document.getElementById('tutor-selection-modal');
  const viewCurrent = () => state.current() && document.getElementById('tutor-selection-modal') === selection;
  const current = () => viewCurrent() && helperRequestForWrite(requestId) === request;
  if (!confirm('この助っ人依頼を削除しますか？\n\nこの操作は取り消せません。') || !current()) return;
  helperPendingWrites.add(Number(requestId));
  try {
    const res = await axios.delete(`${API_BASE}/api/helper-requests/${Number(requestId)}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Helper delete rejected');
    alert('助っ人依頼を削除しました');
    await renderHelpersPage(viewCurrent);
  } catch {
    if (!current()) return;
    console.error('Helper deletion failed');
    alert('助っ人依頼の削除に失敗しました');
  } finally { helperPendingWrites.delete(Number(requestId)); }
}

// ========== Tutor Schedules Page ==========

/**
 * Render Tutor Schedules Page
 */
let scheduleReadGeneration = 0;
function beginScheduleRead(operationCurrent) {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'schedules' || !operationCurrent()) return null;
  const generation = ++scheduleReadGeneration, token = sessionToken, id = currentUser.id, role = currentUser.role;
  const year = selectedScheduleYear, month = selectedScheduleMonth, tab = scheduleTab;
  return () => generation === scheduleReadGeneration && operationCurrent() && sessionToken === token &&
    currentUser?.id === id && currentUser?.role === role && currentPage === 'schedules' &&
    document.getElementById('content') === root && selectedScheduleYear === year && selectedScheduleMonth === month && scheduleTab === tab;
}
async function renderSchedulesPage(operationCurrent = () => true) {
  const readCurrent = beginScheduleRead(operationCurrent);
  if (!readCurrent) return;
  const content = document.getElementById('content');
  
  // Show loading
  content.innerHTML = `
    <div class="text-center py-12">
      <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
      <p class="mt-4 text-gray-600">スケジュールを読み込んでいます...</p>
    </div>
  `;
  
  try {
    // Fetch schedules from API
    const res = await axios.get(`${API_BASE}/api/schedules`);
    
    if (!readCurrent()) return;
    if (res.data.success) {
      let nextSchedules = res.data.data;
      
      // Fetch absence requests for current month
      try {
        const absenceRes = await axios.get(`${API_BASE}/api/schedules/absence-requests?year=${selectedScheduleYear}&month=${selectedScheduleMonth}`);
        if (!readCurrent()) return;
        if (absenceRes.data.success) {
          const absenceRequests = absenceRes.data.data.requests;
          
          // Add absence information to schedules
          nextSchedules = nextSchedules.map(schedule => {
            const uniqueKey = schedule.unique_event_key || schedule.event_id;
            const eventAbsences = absenceRequests[uniqueKey] || [];
            return {
              ...schedule,
              absence_requests: eventAbsences
            };
          });
        }
      } catch (absenceError) {
        if (!readCurrent()) return;
        console.error('Error fetching absence requests');
        // Continue without absence data
      }
      
      if (!readCurrent()) return;
      schedules = nextSchedules;
      renderSchedulesContent();
    } else {
      content.innerHTML = `
        <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
          <i class="fas fa-exclamation-circle text-red-600 text-4xl mb-4"></i>
          <p class="text-red-800 font-semibold">スケジュールの取得に失敗しました</p>
          <p class="text-red-600 mt-2">時間をおいて再度お試しください</p>
        </div>
      `;
    }
  } catch (error) {
    if (!readCurrent()) return;
    console.error('スケジュール取得エラー');
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
        <i class="fas fa-exclamation-circle text-red-600 text-4xl mb-4"></i>
        <p class="text-red-800 font-semibold">スケジュールの取得に失敗しました</p>
        <p class="text-red-600 mt-2">時間をおいて再度お試しください</p>
      </div>
    `;
  }
}

/**
 * Render Schedules Content
 */
function renderSchedulesContent() {
  const content = document.getElementById('content');
  
  content.innerHTML = `
    <!-- Controls -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="flex flex-col gap-4">
        <!-- Top row: Month navigation -->
        <div class="flex items-center justify-between">
          <button data-schedule-read-action="previous-month" class="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition">
            <i class="fas fa-chevron-left mr-2"></i>前月
          </button>
          <h2 class="text-2xl font-bold text-gray-800">
            ${selectedScheduleYear}年${selectedScheduleMonth}月
          </h2>
          <button data-schedule-read-action="next-month" class="px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition">
            来月<i class="fas fa-chevron-right ml-2"></i>
          </button>
        </div>
        
        <!-- Tabs: 受理済み / 申請中 (only for leader+ roles) -->
        ${currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') ? `
          <div class="flex gap-2 border-b border-gray-200">
            <button 
              data-schedule-read-action="tab" data-schedule-tab="confirmed"
              class="px-6 py-3 font-semibold transition ${scheduleTab === 'confirmed' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-600 hover:text-blue-500'}">
              受理済み
            </button>
            <button 
              data-schedule-read-action="tab" data-schedule-tab="pending"
              class="px-6 py-3 font-semibold transition ${scheduleTab === 'pending' ? 'text-blue-600 border-b-2 border-blue-600' : 'text-gray-600 hover:text-blue-500'}">
              申請中
            </button>
          </div>
        ` : ''}
        
        <!-- Second row: Filters (hide for pending tab) -->
        ${scheduleTab === 'confirmed' ? `
        <div class="grid grid-cols-2 md:grid-cols-5 gap-2">`
: '<!-- Filters hidden for pending tab --><div style="display:none;">'}
          <!-- Keyword filter -->
          <select id="keyword-filter" data-schedule-read-filter="keyword" class="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500">
            <option value="all">すべてのキーワード</option>
            <option value="ロープレ">ロープレ</option>
            <option value="1on1">1on1</option>
            <option value="チームMTG">チームMTG</option>
            <option value="チーム研修">チーム研修</option>
            <option value="全Tutor MTG">全Tutor MTG</option>
          </select>
          
          <!-- Date range filter -->
          <select id="date-range-filter" data-schedule-read-filter="date-range" class="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500">
            <option value="all">すべての日付</option>
            <option value="this_week">今週</option>
            <option value="next_week">来週</option>
            <option value="this_month">今月</option>
            <option value="next_month">来月</option>
          </select>
          
          <!-- Leader filter -->
          <select id="leader-filter" data-schedule-read-filter="leader" class="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500">
            ${renderLeaderFilterOptions()}
          </select>
          
          <!-- Attendee filter -->
          <select id="attendee-filter" data-schedule-read-filter="attendee" class="px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500">
            ${renderAttendeeFilterOptions()}
          </select>
          
          <!-- View mode toggle -->
          <div class="flex gap-2">
            <button data-schedule-read-action="view" data-schedule-view="list" class="flex-1 px-3 py-2 ${scheduleViewMode === 'list' ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700'} rounded-lg hover:opacity-80 transition">
              <i class="fas fa-list mr-1"></i>リスト
            </button>
            <button data-schedule-read-action="view" data-schedule-view="calendar" class="flex-1 px-3 py-2 ${scheduleViewMode === 'calendar' ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700'} rounded-lg hover:opacity-80 transition">
              <i class="fas fa-calendar mr-1"></i>カレンダー
            </button>
          </div>
        </div>
        
        <!-- Third row: Actions (hide for pending tab) -->
        ${scheduleTab === 'confirmed' ? `
        <div class="flex gap-2">
          <button data-schedule-read-action="reload" class="px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition">
            <i class="fas fa-sync-alt mr-2"></i>データ更新
          </button>
          <button data-schedule-read-action="clear" class="px-4 py-2 bg-gray-500 text-white rounded-lg hover:bg-gray-600 transition">
            <i class="fas fa-times mr-2"></i>フィルタークリア
          </button>
        </div>
        ` : ''}
      </div>
    </div>

    ${scheduleTab === 'confirmed' ? `
    <!-- Statistics -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-chart-bar mr-2"></i>統計情報
      </h2>
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
        ${renderScheduleStatistics()}
      </div>
    </div>

    <!-- Schedules List or Calendar -->
    <div class="bg-white rounded-lg shadow-md p-6">
      ${scheduleViewMode === 'list' ? renderSchedulesList() : renderSchedulesCalendar()}
    </div>
    ` : `
    <!-- Pending Absence Requests -->
    <div class="bg-white rounded-lg shadow-md p-6">
      ${renderPendingRequests()}
    </div>
    `}
    
    ${scheduleTab === 'confirmed' ? `
    <!-- Attendance Statistics -->
    <div class="bg-white rounded-lg shadow-md p-6 mt-6">
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-user-check mr-2"></i>参加者別出席回数統計
      </h2>
      <div class="overflow-x-auto">
        <table class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Tutor名</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">ロープレ</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">1on1</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">チームMTG</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">チーム研修</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">全Tutor MTG</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">合計</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            ${renderAttendanceStatistics()}
          </tbody>
        </table>
      </div>
    </div>
    ` : ''}
  `;
}

/**
 * Render schedule statistics
 */
function renderScheduleStatistics() {
  // Get filtered schedules
  const filteredSchedules = getFilteredSchedules();
  const total = filteredSchedules.length;
  
  // Count by keyword
  const keywords = Object.create(null);
  filteredSchedules.forEach(schedule => {
    const keyword = schedule.matched_keyword || '不明';
    keywords[keyword] = (keywords[keyword] || 0) + 1;
  });
  
  // Sort by count
  const sortedKeywords = Object.entries(keywords).sort((a, b) => b[1] - a[1]);
  
  // Total stats
  let statsHtml = `
    <div class="bg-blue-50 p-4 rounded-lg">
      <div class="text-sm text-gray-600 mb-1">総スケジュール数</div>
      <div class="text-3xl font-bold text-blue-600">${total}件</div>
    </div>
  `;
  
  // Keyword stats (top 3)
  sortedKeywords.slice(0, 3).forEach(([keyword, count], index) => {
    const colors = [
      { bg: 'bg-green-50', text: 'text-green-600' },
      { bg: 'bg-orange-50', text: 'text-orange-600' },
      { bg: 'bg-purple-50', text: 'text-purple-600' }
    ];
    const color = colors[index] || colors[0];
    
    statsHtml += `
      <div class="${color.bg} p-4 rounded-lg">
        <div class="text-sm text-gray-600 mb-1">${escapeHtml(String(keyword))}</div>
        <div class="text-3xl font-bold ${color.text}">${count}件</div>
      </div>
    `;
  });
  
  return statsHtml;
}

// ==================== Schedule Filter & Navigation Functions ====================

/**
 * Change schedule month
 */
async function changeScheduleMonth(offset) {
  if (!sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'schedules' ||
      !document.getElementById('content') || ![-1, 1].includes(offset)) return;
  selectedScheduleMonth += offset;
  if (selectedScheduleMonth > 12) {
    selectedScheduleMonth = 1;
    selectedScheduleYear++;
  } else if (selectedScheduleMonth < 1) {
    selectedScheduleMonth = 12;
    selectedScheduleYear--;
  }
  
  // Reload data based on current tab
  if (scheduleTab === 'pending') {
    await handleScheduleTabChange('pending');
  } else {
    // Reload schedules with new absence data for the selected month
    await renderSchedulesPage();
  }
}

/**
 * Handle keyword filter change
 */
function handleKeywordFilterChange(value) {
  selectedKeyword = value;
  renderSchedulesContent();
}

/**
 * Handle schedule tab change
 */
async function handleScheduleTabChange(tab, operationCurrent = () => true) {
  if (!operationCurrent()) return;
  if (!['confirmed', 'pending'].includes(tab) || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
      currentPage !== 'schedules' || !document.getElementById('content') || (tab === 'pending' && currentUser.role === 'crew')) return;
  scheduleTab = tab;
  const readCurrent = beginScheduleRead(operationCurrent);
  if (!readCurrent) return;
  
  // Show loading
  const content = document.getElementById('content');
  content.innerHTML = `
    <div class="text-center py-12">
      <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
      <p class="mt-4 text-gray-600">読み込み中...</p>
    </div>
  `;
  
  if (tab === 'pending') {
    // Fetch pending requests
    try {
      const res = await axios.get(`${API_BASE}/api/schedules/absence-requests/pending?year=${selectedScheduleYear}&month=${selectedScheduleMonth}`);
      if (!readCurrent()) return;
      if (res.data.success) {
        pendingRequests = res.data.data.pendingRequests;
      }
    } catch (error) {
      if (!readCurrent()) return;
      console.error('Error fetching pending requests');
      pendingRequests = [];
    }
  }
  
  if (!readCurrent()) return;
  renderSchedulesContent();
}

/**
 * Handle date range filter change
 */
function handleDateRangeFilterChange(value) {
  selectedDateRange = value;
  renderSchedulesContent();
}

/**
 * Handle leader filter change
 */
function handleLeaderFilterChange(value) {
  selectedLeader = value;
  renderSchedulesContent();
}

/**
 * Handle attendee filter change
 */
function handleAttendeeFilterChange(value) {
  selectedAttendee = value;
  renderSchedulesContent();
}

/**
 * Toggle schedule view mode
 */
function toggleScheduleViewMode(mode) {
  scheduleViewMode = mode;
  renderSchedulesContent();
}

/**
 * Clear all schedule filters
 */
function clearScheduleFilters() {
  selectedKeyword = 'all';
  selectedDateRange = 'all';
  selectedLeader = 'all';
  selectedAttendee = 'all';
  renderSchedulesContent();
}

/**
 * Render leader filter options
 */
function renderLeaderFilterOptions() {
  // Get unique leaders from schedules
  const leaders = [...new Set(schedules.map(s => s.leader_name).filter(Boolean))];
  leaders.sort();
  
  let html = `<option value="all" ${selectedLeader === 'all' ? 'selected' : ''}>すべてのリーダー</option>`;
  leaders.forEach(leader => {
    const isSelected = leader === selectedLeader ? 'selected' : '';
    const text = escapeHtml(String(leader));
    html += `<option value="${text.replace(/"/g, '&quot;')}" ${isSelected}>${text}</option>`;
  });
  
  return html;
}

/**
 * Render attendee filter options
 */
function renderAttendeeFilterOptions() {
  // Get unique attendees from all schedules
  const attendeesSet = new Set();
  schedules.forEach(schedule => {
    if (schedule.attendee_names && Array.isArray(schedule.attendee_names)) {
      schedule.attendee_names.forEach(name => {
        if (name) attendeesSet.add(name);
      });
    }
  });
  
  const attendees = [...attendeesSet].sort();
  
  let html = `<option value="all" ${selectedAttendee === 'all' ? 'selected' : ''}>すべての参加者</option>`;
  attendees.forEach(attendee => {
    const isSelected = attendee === selectedAttendee ? 'selected' : '';
    const text = escapeHtml(String(attendee));
    html += `<option value="${text.replace(/"/g, '&quot;')}" ${isSelected}>${text}</option>`;
  });
  
  return html;
}

/**
 * Get filtered schedules based on current filters
 */
function getFilteredSchedules() {
  return schedules.filter(schedule => {
    // Month filter (always applied)
    const scheduleDate = new Date(schedule.start_time);
    const scheduleYear = scheduleDate.getFullYear();
    const scheduleMonth = scheduleDate.getMonth() + 1;
    
    if (scheduleYear !== selectedScheduleYear || scheduleMonth !== selectedScheduleMonth) {
      return false;
    }
    
    // Keyword filter
    if (selectedKeyword !== 'all' && schedule.matched_keyword !== selectedKeyword) {
      return false;
    }
    
    // Date range filter
    if (selectedDateRange !== 'all') {
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const scheduleDay = new Date(scheduleYear, scheduleMonth - 1, scheduleDate.getDate());
      
      const dayOfWeek = today.getDay();
      const thisWeekStart = new Date(today);
      thisWeekStart.setDate(today.getDate() - dayOfWeek);
      const thisWeekEnd = new Date(thisWeekStart);
      thisWeekEnd.setDate(thisWeekStart.getDate() + 6);
      
      const nextWeekStart = new Date(thisWeekStart);
      nextWeekStart.setDate(thisWeekStart.getDate() + 7);
      const nextWeekEnd = new Date(nextWeekStart);
      nextWeekEnd.setDate(nextWeekStart.getDate() + 6);
      
      const thisMonthStart = new Date(now.getFullYear(), now.getMonth(), 1);
      const thisMonthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      
      const nextMonthStart = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      const nextMonthEnd = new Date(now.getFullYear(), now.getMonth() + 2, 0);
      
      switch(selectedDateRange) {
        case 'this_week':
          if (scheduleDay < thisWeekStart || scheduleDay > thisWeekEnd) return false;
          break;
        case 'next_week':
          if (scheduleDay < nextWeekStart || scheduleDay > nextWeekEnd) return false;
          break;
        case 'this_month':
          if (scheduleDay < thisMonthStart || scheduleDay > thisMonthEnd) return false;
          break;
        case 'next_month':
          if (scheduleDay < nextMonthStart || scheduleDay > nextMonthEnd) return false;
          break;
      }
    }
    
    // Leader filter
    if (selectedLeader !== 'all') {
      // If leader filter is set, show schedules where user is leader OR attendee
      const attendees = schedule.attendee_names || [];
      const isLeader = schedule.leader_name === selectedLeader;
      const isAttendee = attendees.includes(selectedLeader);
      
      if (!isLeader && !isAttendee) {
        return false;
      }
    }
    
    // Attendee filter (independent from leader filter)
    if (selectedAttendee !== 'all' && selectedAttendee !== selectedLeader) {
      const attendees = schedule.attendee_names || [];
      if (!attendees.includes(selectedAttendee)) {
        return false;
      }
    }
    
    return true;
  });
}

/**
 * Render schedules list view
 */
function renderSchedulesList() {
  const text = value => escapeHtml(String(value ?? ''));
  const attribute = value => text(value).replace(/"/g, '&quot;');
  const filteredSchedules = getFilteredSchedules();
  
  if (filteredSchedules.length === 0) {
    return `
      <h2 class="text-xl font-bold text-gray-800 mb-4">
        <i class="fas fa-calendar-check mr-2"></i>スケジュール一覧
      </h2>
      <div class="text-center py-8">
        <i class="fas fa-inbox text-4xl text-gray-400 mb-2"></i>
        <p class="text-gray-500">表示するスケジュールがありません</p>
      </div>
    `;
  }
  
  // Sort by date (ascending)
  const sortedSchedules = [...filteredSchedules].sort((a, b) => {
    if (!a.start_time) return 1;
    if (!b.start_time) return -1;
    return new Date(a.start_time) - new Date(b.start_time);
  });
  
  return `
    <h2 class="text-xl font-bold text-gray-800 mb-4">
      <i class="fas fa-calendar-check mr-2"></i>スケジュール一覧 (${filteredSchedules.length}件)
    </h2>
    <div class="overflow-x-auto">
      <table class="min-w-full divide-y divide-gray-200">
        <thead class="bg-gray-50">
          <tr>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">キーワード</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">リーダー名</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">スケジュール名</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">日付</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">時間</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">参加者</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">不参加申請済み</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">アクション</th>
          </tr>
        </thead>
        <tbody class="bg-white divide-y divide-gray-200">
          ${sortedSchedules.map(schedule => {
            const keyword = schedule.matched_keyword || '-';
            const leaderName = schedule.leader_name || '-';
            const title = schedule.title || '-';
            const scheduleDate = schedule.schedule_date || '-';
            const scheduleTime = schedule.schedule_time || '-';
            const attendeeNames = schedule.attendee_names && schedule.attendee_names.length > 0
              ? schedule.attendee_names.join(', ')
              : '-';
            
            // Get absence requests for this schedule
            const absenceRequests = schedule.absence_requests || [];
            
            // Remove duplicates: keep only the latest request per tutor
            const uniqueAbsenceRequests = [];
            const seenTutors = new Set();
            
            // Sort by created_at descending (latest first)
            const sortedAbsences = [...absenceRequests].sort((a, b) => 
              new Date(b.created_at) - new Date(a.created_at)
            );
            
            sortedAbsences.forEach(req => {
              if (!seenTutors.has(req.tutor_email)) {
                uniqueAbsenceRequests.push(req);
                seenTutors.add(req.tutor_email);
              }
            });
            
            const absenceNames = uniqueAbsenceRequests.length > 0
              ? uniqueAbsenceRequests.map(req => {
                  const typeLabel = req.absence_type === 'cancel' ? 'キャンセル' : 'リスケ';
                  const typeColor = req.absence_type === 'cancel' ? 'text-red-600' : 'text-orange-600';
                  
                  // Add cancel button if this is current user's request
                  const isOwnRequest = currentTutorEmail && req.tutor_email === currentTutorEmail;
                  const uniqueKey = schedule.unique_event_key || schedule.event_id;
                  const cancelButton = isOwnRequest 
                    ? `<button data-absence-action="cancel" data-absence-event-key="${attribute(uniqueKey)}" data-absence-email="${attribute(req.tutor_email)}" class="ml-2 text-xs px-2 py-1 bg-gray-200 hover:bg-gray-300 rounded" title="取り下げる">
                         <i class="fas fa-times"></i>
                       </button>`
                    : '';
                  
                  return `<span class="${typeColor} font-semibold">${text(req.tutor_name)} (${typeLabel})${cancelButton}</span>`;
                }).join(', ')
              : '<span class="text-gray-400">-</span>';
            
            // Keyword badge colors
            const keywordColors = {
              'ロープレ': 'bg-blue-100 text-blue-800',
              '1on1': 'bg-green-100 text-green-800',
              'チームMTG': 'bg-orange-100 text-orange-800',
              'チーム研修': 'bg-purple-100 text-purple-800',
              '全Tutor MTG': 'bg-pink-100 text-pink-800'
            };
            const colorClass = keywordColors[keyword] || 'bg-gray-100 text-gray-800';
            
            // Convert schedule object to JSON string for onclick (escape quotes)
            const scheduleJson = encodeURIComponent(JSON.stringify(schedule));
            
            return `
              <tr class="hover:bg-gray-50">
                <td class="px-4 py-3 whitespace-nowrap">
                  <span class="px-2 py-1 text-xs font-semibold rounded-full ${colorClass}">
                    ${text(keyword)}
                  </span>
                </td>
                <td class="px-4 py-3 whitespace-nowrap text-sm font-semibold text-gray-900">${text(leaderName)}</td>
                <td class="px-4 py-3 text-sm text-gray-900">${text(title)}</td>
                <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${text(scheduleDate)}</td>
                <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${text(scheduleTime)}</td>
                <td class="px-4 py-3 text-sm text-gray-600">${text(attendeeNames)}</td>
                <td class="px-4 py-3 text-sm">${absenceNames}</td>
                <td class="px-4 py-3 whitespace-nowrap">
                  <button 
                    data-absence-prepare-action="open" data-absence-schedule="${scheduleJson}"
                    class="px-3 py-1 text-sm bg-red-100 text-red-700 rounded hover:bg-red-200 transition"
                  >
                    <i class="fas fa-calendar-times mr-1"></i>不参加申請
                  </button>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

/**
 * Render schedules calendar view
 */
function renderSchedulesCalendar() {
  const text = value => escapeHtml(String(value ?? ''));
  const filteredSchedules = getFilteredSchedules();
  
  // Get days in selected month
  const firstDay = new Date(selectedScheduleYear, selectedScheduleMonth - 1, 1);
  const lastDay = new Date(selectedScheduleYear, selectedScheduleMonth, 0);
  const daysInMonth = lastDay.getDate();
  const startDayOfWeek = firstDay.getDay();
  
  // Create calendar grid
  const calendar = [];
  for (let i = 0; i < daysInMonth; i++) {
    calendar.push({
      day: i + 1,
      schedules: filteredSchedules.filter(s => {
        const scheduleDate = new Date(s.start_time);
        return scheduleDate.getDate() === (i + 1);
      })
    });
  }
  
  return `
    <h2 class="text-xl font-bold text-gray-800 mb-4">
      <i class="fas fa-calendar-alt mr-2"></i>カレンダー表示
    </h2>
    <div class="grid grid-cols-7 gap-2">
      <!-- Day headers -->
      <div class="text-center font-semibold text-sm text-red-600 p-2">日</div>
      <div class="text-center font-semibold text-sm text-gray-700 p-2">月</div>
      <div class="text-center font-semibold text-sm text-gray-700 p-2">火</div>
      <div class="text-center font-semibold text-sm text-gray-700 p-2">水</div>
      <div class="text-center font-semibold text-sm text-gray-700 p-2">木</div>
      <div class="text-center font-semibold text-sm text-gray-700 p-2">金</div>
      <div class="text-center font-semibold text-sm text-blue-600 p-2">土</div>
      
      <!-- Empty cells before first day -->
      ${Array(startDayOfWeek).fill(0).map(() => '<div class="border border-gray-200 bg-gray-50 min-h-24"></div>').join('')}
      
      <!-- Calendar days -->
      ${calendar.map(dayData => {
        const dayOfWeek = (startDayOfWeek + dayData.day - 1) % 7;
        const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
        const bgColor = isWeekend ? 'bg-blue-50' : 'bg-white';
        
        return `
          <div class="border border-gray-300 ${bgColor} min-h-24 p-2">
            <div class="text-sm font-semibold mb-1 ${dayOfWeek === 0 ? 'text-red-600' : dayOfWeek === 6 ? 'text-blue-600' : 'text-gray-700'}">
              ${dayData.day}
            </div>
            <div class="space-y-1">
              ${dayData.schedules.map(schedule => {
                const keyword = schedule.matched_keyword || '';
                const time = schedule.schedule_time || '';
                const keywordColors = {
                  'ロープレ': 'bg-blue-200 border-blue-400',
                  '1on1': 'bg-green-200 border-green-400',
                  'チームMTG': 'bg-orange-200 border-orange-400',
                  'チーム研修': 'bg-purple-200 border-purple-400',
                  '全Tutor MTG': 'bg-pink-200 border-pink-400'
                };
                const colorClass = keywordColors[keyword] || 'bg-gray-200 border-gray-400';
                
                return `
                  <div class="text-xs p-1 rounded border ${colorClass} truncate" title="${text(schedule.title || '').replace(/"/g, '&quot;')}">
                    <div class="font-semibold">${text(time)}</div>
                    <div>${text(keyword)}</div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}

/**
 * Render attendance statistics
 */
function renderAttendanceStatistics() {
  const text = value => escapeHtml(String(value ?? ''));
  // Get filtered schedules
  const filteredSchedules = getFilteredSchedules();
  
  // Count attendance by tutor and keyword
  const attendanceMap = Object.create(null);
  
  filteredSchedules.forEach(schedule => {
    const keyword = schedule.matched_keyword || '不明';
    const attendees = schedule.attendee_names || [];
    
    attendees.forEach(attendeeName => {
      if (!attendanceMap[attendeeName]) {
        attendanceMap[attendeeName] = {
          'ロープレ': 0,
          '1on1': 0,
          'チームMTG': 0,
          'チーム研修': 0,
          '全Tutor MTG': 0,
          total: 0
        };
      }
      
      if (attendanceMap[attendeeName][keyword] !== undefined) {
        attendanceMap[attendeeName][keyword]++;
      }
      attendanceMap[attendeeName].total++;
    });
  });
  
  // Sort by total attendance (descending)
  const sortedAttendees = Object.entries(attendanceMap).sort((a, b) => b[1].total - a[1].total);
  
  if (sortedAttendees.length === 0) {
    return `
      <tr>
        <td colspan="6" class="px-6 py-8 text-center text-gray-500">
          <i class="fas fa-inbox text-4xl mb-2"></i>
          <p>参加者データがありません</p>
        </td>
      </tr>
    `;
  }
  
  return sortedAttendees.map(([name, counts]) => {
    return `
      <tr class="hover:bg-gray-50">
        <td class="px-4 py-3 whitespace-nowrap text-sm font-semibold text-gray-900">${text(name)}</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${counts['ロープレ']}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${counts['1on1']}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${counts['チームMTG']}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${counts['チーム研修']}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${counts['全Tutor MTG']}回</td>
        <td class="px-4 py-3 whitespace-nowrap text-sm font-bold text-blue-600">${counts.total}回</td>
      </tr>
    `;
  }).join('');
}

/**
 * Render pending absence requests
 */
function renderPendingRequests() {
  const text = value => escapeHtml(String(value ?? ''));
  if (!pendingRequests || pendingRequests.length === 0) {
    return `
      <div class="text-center py-12">
        <i class="fas fa-inbox text-gray-400 text-5xl mb-4"></i>
        <p class="text-gray-600 text-lg">申請中の不参加申請はありません</p>
      </div>
    `;
  }
  
  return `
    <h2 class="text-xl font-bold text-gray-800 mb-4">
      <i class="fas fa-clock mr-2"></i>申請中の不参加申請 (${pendingRequests.length}件)
    </h2>
    <div class="space-y-4">
      ${pendingRequests.map(event => {
        const keywordColors = {
          'ロープレ': 'bg-blue-100 text-blue-800',
          '1on1': 'bg-green-100 text-green-800',
          'チームMTG': 'bg-orange-100 text-orange-800',
          'チーム研修': 'bg-purple-100 text-purple-800',
          '全Tutor MTG': 'bg-pink-100 text-pink-800'
        };
        const colorClass = keywordColors[event.matched_keyword] || 'bg-gray-100 text-gray-800';
        
        return `
          <div class="border border-gray-200 rounded-lg p-4">
            <div class="flex items-start justify-between mb-3">
              <div>
                <div class="flex items-center gap-2 mb-2">
                  <span class="px-3 py-1 rounded-full text-sm font-semibold ${colorClass}">
                    ${text(event.matched_keyword || '-')}
                  </span>
                  <h3 class="text-lg font-semibold text-gray-900">${text(event.schedule_title || '（タイトルなし）')}</h3>
                </div>
                <p class="text-gray-600">
                  <i class="fas fa-calendar mr-2"></i>${text(event.schedule_date)} ${text(event.schedule_time)}
                </p>
              </div>
            </div>
            
            <div class="space-y-2">
              ${event.requests.map(req => `
                <div class="bg-gray-50 rounded-lg p-3 flex items-start justify-between">
                  <div class="flex-1">
                    <div class="flex items-center gap-2 mb-1">
                      <span class="font-semibold text-gray-900">${text(req.tutor_name)}</span>
                      <span class="px-2 py-1 rounded text-xs font-semibold ${req.absence_type === 'cancel' ? 'bg-red-100 text-red-800' : 'bg-orange-100 text-orange-800'}">
                        ${req.absence_type === 'cancel' ? 'キャンセル' : 'リスケ'}
                      </span>
                    </div>
                    <p class="text-sm text-gray-600 mb-1">理由: ${text(req.reason || '（理由なし）')}</p>
                    <p class="text-xs text-gray-500">申請日時: ${new Date(req.created_at).toLocaleString('ja-JP')}</p>
                  </div>
                  ${currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader') && Number.isSafeInteger(Number(req.id)) && Number(req.id) > 0 ? `
                    <button 
                      data-absence-action="approve" data-absence-request-id="${Number(req.id)}"
                      class="ml-4 px-4 py-2 bg-green-600 text-white rounded-lg hover:bg-green-700 transition text-sm font-semibold">
                      <i class="fas fa-check mr-1"></i>受理
                    </button>
                  ` : ''}
                </div>
              `).join('')}
            </div>
          </div>
        `;
      }).join('')}
    </div>
  `;
}



function handleAbsenceActionClick(event) {
  const control = event.target?.closest?.('button[data-absence-action]');
  const root = document.getElementById('content');
  if (!control || control.disabled || !root?.contains(control) || !sessionToken || !currentUser ||
      !['admin', 'leader', 'crew'].includes(currentUser.role) || currentPage !== 'schedules') return;
  if (control.dataset.absenceAction === 'approve') {
    if (!['admin', 'leader'].includes(currentUser.role) || !/^[1-9]\d*$/.test(control.dataset.absenceRequestId || '')) return;
    const id = Number(control.dataset.absenceRequestId);
    if (!Number.isSafeInteger(id)) return;
    const request = pendingRequests.flatMap(event => event.requests || []).find(row => Number(row.id) === id);
    if (request) return approveAbsenceRequest(id, request.tutor_name || '');
  } else if (control.dataset.absenceAction === 'cancel') {
    const key = control.dataset.absenceEventKey, email = control.dataset.absenceEmail;
    if (!key || !email || email !== currentTutorEmail) return;
    const schedule = getFilteredSchedules().find(row => String(row.unique_event_key || row.event_id) === key);
    if (schedule?.absence_requests?.some(row => row.tutor_email === email)) return cancelAbsenceRequest(key, email);
  }
}

document.addEventListener('click', handleAbsenceActionClick);

// ==================== Absence Request Modal ====================

let selectedScheduleForAbsence = null;

/**
 * Open absence request modal
 */
function openAbsenceRequestModal(schedule) {
  if (!sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
      currentPage !== 'schedules' || !getFilteredSchedules().includes(schedule)) return;
  selectedScheduleForAbsence = schedule;
  
  const modal = document.createElement('div');
  modal.id = 'absence-request-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-md w-full mx-4">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-calendar-times mr-2 text-red-600"></i>不参加申請
        </h2>
        <button data-absence-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      
      <div class="p-6">
        <!-- Schedule info -->
        <div class="bg-gray-50 rounded-lg p-4 mb-4">
          <div class="text-sm text-gray-600 mb-1">スケジュール詳細</div>
          <div class="font-semibold text-gray-900">${escapeHtml(schedule.title || '（タイトルなし）')}</div>
          <div class="text-sm text-gray-600 mt-2">
            <i class="fas fa-calendar mr-1"></i>${escapeHtml(schedule.schedule_date)} ${escapeHtml(schedule.schedule_time)}
          </div>
          <div class="text-sm text-gray-600 mt-1">
            <i class="fas fa-tag mr-1"></i>${escapeHtml(schedule.matched_keyword || '-')}
          </div>
        </div>
        
        <!-- Absence type selection -->
        <div class="mb-4">
          <label class="block text-sm font-medium text-gray-700 mb-2">
            不参加の種別<span class="text-red-500 ml-1">*</span>
          </label>
          <div class="space-y-2">
            <label class="flex items-center p-3 border border-gray-300 rounded-lg cursor-pointer hover:bg-gray-50">
              <input type="radio" name="absence-type" value="cancel" class="mr-3" checked>
              <div>
                <div class="font-semibold text-gray-900">キャンセル</div>
                <div class="text-xs text-gray-500">スケジュール自体をキャンセルする</div>
              </div>
            </label>
            <label class="flex items-center p-3 border border-gray-300 rounded-lg cursor-pointer hover:bg-gray-50">
              <input type="radio" name="absence-type" value="reschedule" class="mr-3">
              <div>
                <div class="font-semibold text-gray-900">リスケ</div>
                <div class="text-xs text-gray-500">日程を変更する</div>
              </div>
            </label>
          </div>
        </div>
        
        <!-- Reason input -->
        <div class="mb-6">
          <label class="block text-sm font-medium text-gray-700 mb-2">
            理由<span class="text-red-500 ml-1">*</span>
          </label>
          <textarea 
            id="absence-reason" 
            rows="3" 
            class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-blue-500"
            placeholder="不参加の理由を入力してください"
          ></textarea>
        </div>
        
        <!-- Actions -->
        <div class="flex gap-3">
          <button 
            data-absence-prepare-action="close"
            class="flex-1 px-4 py-2 border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition"
          >
            キャンセル
          </button>
          <button 
            id="absence-request-submit" onclick="submitAbsenceRequest()"
            class="flex-1 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition"
          >
            <i class="fas fa-paper-plane mr-2"></i>申請する
          </button>
        </div>
      </div>
    </div>
  `;
  
  document.body.appendChild(modal);
}

/**
 * Close absence request modal
 */
function closeAbsenceRequestModal() {
  const modal = document.getElementById('absence-request-modal');
  if (modal) {
    modal.remove();
  }
  selectedScheduleForAbsence = null;
}

/**
 * Submit absence request
 */
const absencePendingWrites = new Set();
function captureAbsenceOperation() {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'schedules') return null;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role, email = currentTutorEmail;
  const name = currentTutorName, tab = scheduleTab, year = selectedScheduleYear, month = selectedScheduleMonth;
  return () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'schedules' && document.getElementById('content') === root && currentTutorEmail === email &&
    currentTutorName === name && scheduleTab === tab && selectedScheduleYear === year && selectedScheduleMonth === month;
}
async function submitAbsenceRequest() {
  const active = captureAbsenceOperation(), schedule = selectedScheduleForAbsence;
  const modal = document.getElementById('absence-request-modal'), button = document.getElementById('absence-request-submit');
  const reasonInput = document.getElementById('absence-reason');
  const radio = modal?.querySelector('input[name="absence-type"]:checked');
  if (!active || !schedule || !modal || !button || button.disabled || !modal.contains(button) ||
      !modal.contains(reasonInput) || !document.body.contains(modal) || !radio) return;
  if (!currentTutorEmail || !currentTutorName) { alert('ヘッダーから現在のTutorを選択してください'); return; }
  const reason = reasonInput.value.trim(), absenceType = radio.value;
  if (!reason) { alert('理由を入力してください'); return; }
  if (!['cancel', 'reschedule'].includes(absenceType)) return;
  const eventId = schedule.unique_event_key || schedule.event_id;
  if (typeof eventId !== 'string' || !eventId || !getFilteredSchedules().includes(schedule)) return;
  const key = JSON.stringify([eventId, currentTutorEmail]);
  if (absencePendingWrites.has(key)) return;
  const fields = ['unique_event_key', 'event_id', 'schedule_date', 'schedule_time', 'title', 'matched_keyword', 'account'];
  const values = fields.map(field => schedule[field]);
  const current = () => active() && selectedScheduleForAbsence === schedule && getFilteredSchedules().includes(schedule) &&
    fields.every((field, i) => schedule[field] === values[i]) && document.getElementById('absence-request-modal') === modal &&
    document.body.contains(modal) && document.getElementById('absence-request-submit') === button && modal.contains(button) &&
    document.getElementById('absence-reason') === reasonInput && reasonInput.value.trim() === reason &&
    modal.querySelector('input[name="absence-type"]:checked') === radio && radio.value === absenceType;
  const payload = { event_id: eventId, tutor_email: currentTutorEmail, tutor_name: currentTutorName,
    absence_type: absenceType, reason, schedule_date: schedule.schedule_date, schedule_time: schedule.schedule_time,
    schedule_title: schedule.title, matched_keyword: schedule.matched_keyword, leader_email: schedule.account };
  const originalText = button.innerHTML;
  absencePendingWrites.add(key);
  button.disabled = true;
  button.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>送信中...';
  try {
    const response = await axios.post(`${API_BASE}/api/schedules/absence`, payload);
    if (!current()) return;
    if (!response.data.success) throw new Error('Absence request rejected');
    alert(absenceType === 'reschedule' ? '不参加申請が完了しました\n種別: リスケ\n\n⚠️ 忘れずに再予約してください！' : '不参加申請が完了しました\n種別: キャンセル');
    closeAbsenceRequestModal();
    if (active()) await renderSchedulesPage(active);
  } catch {
    if (current()) { console.error('Absence request failed'); alert('申請に失敗しました'); }
  } finally {
    absencePendingWrites.delete(key);
    if (document.getElementById('absence-request-modal') === modal && document.getElementById('absence-request-submit') === button && modal.contains(button)) {
      button.disabled = false; button.innerHTML = originalText;
    }
  }
}

/** Withdraw only the selected Tutor's cached request. */
async function cancelAbsenceRequest(eventId, tutorEmail) {
  const active = captureAbsenceOperation();
  if (!active || typeof eventId !== 'string' || !eventId || !tutorEmail || tutorEmail !== currentTutorEmail) return;
  const schedule = getFilteredSchedules().find(row => String(row.unique_event_key || row.event_id) === eventId);
  const request = schedule?.absence_requests?.find(row => row.tutor_email === tutorEmail);
  if (!request) return;
  const current = () => active() && getFilteredSchedules().includes(schedule) &&
    String(schedule.unique_event_key || schedule.event_id) === eventId && schedule.absence_requests?.includes(request) && request.tutor_email === tutorEmail;
  const key = JSON.stringify([eventId, tutorEmail]);
  if (absencePendingWrites.has(key) || !confirm('不参加申請を取り下げますか？') || !current() || absencePendingWrites.has(key)) return;
  absencePendingWrites.add(key);
  try {
    const response = await axios.delete(`${API_BASE}/api/schedules/absence/${encodeURIComponent(eventId)}/${encodeURIComponent(tutorEmail)}`);
    if (!current()) return;
    if (!response.data.success) throw new Error('Absence withdrawal rejected');
    alert('不参加申請を取り下げました');
    if (active()) await renderSchedulesPage(active);
  } catch {
    if (current()) { console.error('Absence withdrawal failed'); alert('取り下げに失敗しました'); }
  } finally { absencePendingWrites.delete(key); }
}

/** Approve only a currently cached request as a manager. */
async function approveAbsenceRequest(requestId, tutorName) {
  const active = captureAbsenceOperation();
  if (!active || !['admin', 'leader'].includes(currentUser.role) || !/^[1-9]\d*$/.test(String(requestId)) || !Number.isSafeInteger(Number(requestId))) return;
  const event = pendingRequests.find(event => event.requests?.some(row => Number(row.id) === Number(requestId)));
  const request = event?.requests.find(row => Number(row.id) === Number(requestId));
  if (!request) return;
  const requestEmail = request.tutor_email, requestName = request.tutor_name, eventId = event.unique_event_key || event.event_id || request.event_id || '';
  const current = () => active() && pendingRequests.includes(event) && event.requests?.includes(request) && Number(request.id) === Number(requestId) &&
    request.tutor_email === requestEmail && request.tutor_name === requestName && (event.unique_event_key || event.event_id || request.event_id || '') === eventId;
  const key = JSON.stringify([String(eventId), requestEmail]);
  const idKey = `approve:${Number(requestId)}`;
  if (absencePendingWrites.has(key) || absencePendingWrites.has(idKey) ||
      !confirm(`${request.tutor_name || ''} さんの不参加申請を受理しますか？`) || !current() || absencePendingWrites.has(key) || absencePendingWrites.has(idKey)) return;
  absencePendingWrites.add(key); absencePendingWrites.add(idKey);
  try {
    const response = await axios.post(`${API_BASE}/api/schedules/absence/${Number(requestId)}/approve`, {
      leader_email: currentUser.email, leader_name: currentUser.name || currentUser.email
    });
    if (!current()) return;
    if (!response.data.success) throw new Error('Absence approval rejected');
    alert('不参加申請を受理しました');
    if (active()) {
      scheduleTab = 'pending';
      const refreshCurrent = captureAbsenceOperation();
      if (refreshCurrent) await handleScheduleTabChange('pending', refreshCurrent);
    }
  } catch {
    if (current()) { console.error('Absence approval failed'); alert('受理に失敗しました'); }
  } finally { absencePendingWrites.delete(key); absencePendingWrites.delete(idKey); }
}

// ==================== Current Tutor Management ====================

/**
 * Handle current tutor change
 */
function handleCurrentTutorChange(email) {
  if (!email) {
    currentTutorEmail = null;
    currentTutorName = null;
    localStorage.removeItem('currentTutorEmail');
    localStorage.removeItem('currentTutorName');
  } else {
    const tutor = tutors.find(t => t.email === email);
    if (tutor) {
      currentTutorEmail = email;
      currentTutorName = tutor.tutor_name;
      localStorage.setItem('currentTutorEmail', email);
      localStorage.setItem('currentTutorName', tutor.tutor_name);
    }
  }
  
  // Re-render header to update display
  renderHeader();
  renderApp();
}

// ==================== Absence Stats Management ====================

let absenceStats = null;
let selectedStatsYear = new Date().getFullYear();
let selectedStatsMonth = new Date().getMonth() + 1;

/**
 * Fetch absence stats for selected month
 */
let absenceStatsReadGeneration = 0;
async function fetchAbsenceStats(year, month) {
  const root = document.getElementById('content'), container = document.getElementById('absence-stats-container');
  if (!root || !container || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'tutors' ||
      year !== selectedStatsYear || month !== selectedStatsMonth) return null;
  const generation = ++absenceStatsReadGeneration, token = sessionToken, id = currentUser.id, role = currentUser.role;
  const current = () => generation === absenceStatsReadGeneration && sessionToken === token && currentUser?.id === id &&
    currentUser?.role === role && currentPage === 'tutors' && document.getElementById('content') === root &&
    document.getElementById('absence-stats-container') === container && selectedStatsYear === year && selectedStatsMonth === month;
  try {
    const response = await axios.get(`${API_BASE}/api/schedules/absence-stats?year=${year}&month=${month}`);
    if (!current()) return null;
    if (!response.data.success) throw new Error('Absence stats rejected');
    absenceStats = response.data.data;
    renderAbsenceStatsSection();
    return absenceStats;
  } catch {
    if (!current()) return null;
    console.error('Error fetching absence stats');
    absenceStats = null;
    container.innerHTML = '<p class="text-red-600 text-center py-8">統計の取得に失敗しました</p>';
  }
  return null;
}

/** Change absence stats month. */
async function changeAbsenceStatsMonth(offset) {
  if (!sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'tutors' ||
      !document.getElementById('absence-stats-container') || ![-1, 1].includes(offset)) return;
  selectedStatsMonth += offset;
  if (selectedStatsMonth > 12) { selectedStatsMonth = 1; selectedStatsYear++; }
  else if (selectedStatsMonth < 1) { selectedStatsMonth = 12; selectedStatsYear--; }
  await fetchAbsenceStats(selectedStatsYear, selectedStatsMonth);
}

/**
 * Render absence stats section
 */
function renderAbsenceStatsSection() {
  const text = value => escapeHtml(String(value ?? ''));
  const statsContainer = document.getElementById('absence-stats-container');
  if (!statsContainer) return;
  
  // Check permission
  if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
    return;
  }
  
  if (!absenceStats || !absenceStats.stats || absenceStats.stats.length === 0) {
    statsContainer.innerHTML = `
      <div class="text-center py-8 text-gray-500">
        <i class="fas fa-inbox text-4xl mb-2"></i>
        <p>${text(selectedStatsYear)}年${text(selectedStatsMonth)}月のデータがありません</p>
      </div>
    `;
    return;
  }
  
  statsContainer.innerHTML = `
    <table class="min-w-full divide-y divide-gray-200">
      <thead class="bg-gray-50">
        <tr>
          <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Tutor名</th>
          <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">出席予定</th>
          <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">キャンセル</th>
          <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">リスケ</th>
          <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">合計</th>
          <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">出席率</th>
        </tr>
      </thead>
      <tbody class="bg-white divide-y divide-gray-200">
        ${absenceStats.stats.map(stat => {
          const cancelClass = stat.cancel_count >= 10 ? 'text-red-600 font-bold' : stat.cancel_count >= 5 ? 'text-orange-600 font-semibold' : 'text-gray-600';
          const rescheduleClass = stat.reschedule_count >= 10 ? 'text-red-600 font-bold' : stat.reschedule_count >= 5 ? 'text-orange-600 font-semibold' : 'text-gray-600';
          const totalClass = stat.total_count >= 15 ? 'text-red-600 font-bold' : stat.total_count >= 10 ? 'text-orange-600 font-semibold' : 'text-gray-600';
          
          // Attendance rate color coding
          const attendanceRate = stat.attendance_rate || 0;
          const attendanceRateClass = attendanceRate <= 25 ? 'text-red-600 font-bold' : 
                                     attendanceRate <= 50 ? 'text-orange-600 font-semibold' : 
                                     'text-green-600';
          
          return `
            <tr class="hover:bg-gray-50">
              <td class="px-4 py-3 whitespace-nowrap text-sm font-semibold text-gray-900">${text(stat.tutor_name)}</td>
              <td class="px-4 py-3 whitespace-nowrap text-center text-sm text-gray-600">${text(stat.scheduled_count || 0)}回</td>
              <td class="px-4 py-3 whitespace-nowrap text-center text-sm ${cancelClass}">${text(stat.cancel_count)}回</td>
              <td class="px-4 py-3 whitespace-nowrap text-center text-sm ${rescheduleClass}">${text(stat.reschedule_count)}回</td>
              <td class="px-4 py-3 whitespace-nowrap text-center text-sm ${totalClass}">${text(stat.total_count)}回</td>
              <td class="px-4 py-3 whitespace-nowrap text-center text-sm ${attendanceRateClass}">${attendanceRate.toFixed(1)}%</td>
            </tr>
          `;
        }).join('')}
      </tbody>
    </table>
  `;
}

/**
 * ============================================
 * Authentication Functions
 * ============================================
 */

/**
 * Verify session and load user data
 */
async function verifySession() {
  if (!sessionToken) {
    return false;
  }
  
  try {
    const response = await axios.get(`${API_BASE}/api/auth/verify`, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      currentUser = response.data.data.user;
      currentTutorEmail = currentUser.email;
      currentTutorName = currentUser.tutorName;
      return true;
    } else {
      // Session invalid
      sessionToken = null;
      localStorage.removeItem('sessionToken');
      return false;
    }
  } catch (error) {
    console.error('Session verification failed:', error);
    sessionToken = null;
    localStorage.removeItem('sessionToken');
    return false;
  }
}

/**
 * Show login page
 */
function showLoginPage() {
  document.getElementById('issued-password-dialog')?.close();
  destroyTutorNpsChart();
  if (typeof clearAllBroadcastAuthenticatedImages === 'function') clearAllBroadcastAuthenticatedImages();
  closeEditDiscordModal();
  if (typeof clearAllRedListAuthenticatedImages === 'function') clearAllRedListAuthenticatedImages();
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center p-4">
      <div class="bg-white rounded-lg shadow-xl max-w-md w-full p-8">
        <div class="text-center mb-8">
          <h1 class="text-3xl font-bold text-gray-800 mb-2">
            <i class="fas fa-user-lock mr-2 text-indigo-600"></i>
            WannaV 中央管理システム
          </h1>
          <p class="text-gray-600">ログインしてください</p>
        </div>
        
        <form id="login-form" class="space-y-6">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              メールアドレス
            </label>
            <input 
              type="email" 
              id="login-email" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
              required
              autocomplete="email"
            />
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              パスワード
            </label>
            <input 
              type="password" 
              id="login-password" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
              required
              autocomplete="current-password"
            />
          </div>
          
          <div id="login-error" class="hidden text-red-600 text-sm"></div>
          
          <button 
            type="submit" 
            class="w-full bg-indigo-600 text-white py-3 rounded-lg hover:bg-indigo-700 transition font-semibold"
          >
            <i class="fas fa-sign-in-alt mr-2"></i>
            ログイン
          </button>
        </form>
      </div>
    </div>
  `;
  
  document.getElementById('login-form').addEventListener('submit', handleLogin);
}

/**
 * Handle login
 */
async function handleLogin(e) {
  e.preventDefault();
  
  const email = document.getElementById('login-email').value;
  const password = document.getElementById('login-password').value;
  const errorDiv = document.getElementById('login-error');
  
  try {
    const response = await axios.post(`${API_BASE}/api/auth/login`, {
      email,
      password
    });
    
    if (response.data.success) {
      sessionToken = response.data.data.sessionToken;
      currentUser = response.data.data.user;
      currentTutorEmail = currentUser.email;
      currentTutorName = currentUser.tutorName;
      
      localStorage.setItem('sessionToken', sessionToken);
      recordUserActivity();
      
      // Check if password change is required
      if (currentUser.mustChangePassword) {
        showChangePasswordPage(true); // true = first time
      } else {
        // Load main app
        renderHeader();
        await loadInitialData();
        await renderApp();
      }
    } else {
      errorDiv.textContent = response.data.error || 'ログインに失敗しました';
      errorDiv.classList.remove('hidden');
    }
  } catch (error) {
    errorDiv.textContent = error.response?.data?.error || 'ログインに失敗しました';
    errorDiv.classList.remove('hidden');
  }
}

/**
 * Show change password page
 */
function showChangePasswordPage(isFirstTime = false) {
  const app = document.getElementById('app');
  app.innerHTML = `
    <div class="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-100 flex items-center justify-center p-4">
      <div class="bg-white rounded-lg shadow-xl max-w-md w-full p-8">
        <div class="text-center mb-8">
          <h1 class="text-2xl font-bold text-gray-800 mb-2">
            <i class="fas fa-key mr-2 text-indigo-600"></i>
            パスワード変更${isFirstTime ? '（初回ログイン）' : ''}
          </h1>
          ${isFirstTime ? '<p class="text-sm text-gray-600">初回ログインのため、パスワードを変更してください</p>' : ''}
        </div>
        
        <form id="change-password-form" class="space-y-6">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              現在のパスワード
            </label>
            <input 
              type="password" 
              id="current-password" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
              required
            />
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              新しいパスワード（15文字以上）
            </label>
            <input 
              type="password" 
              id="new-password" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
              required
              minlength="15"
            />
            <p class="mt-2 text-xs text-gray-600">15文字以上・UTF-8で72バイト以内。日本語や絵文字は1文字が複数バイトになります。</p>
          </div>
          
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              新しいパスワード（確認）
            </label>
            <input 
              type="password" 
              id="confirm-password" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
              required
              minlength="15"
            />
          </div>
          
          <div id="change-password-error" class="hidden text-red-600 text-sm"></div>
          
          <button 
            type="submit" 
            class="w-full bg-indigo-600 text-white py-3 rounded-lg hover:bg-indigo-700 transition font-semibold"
          >
            <i class="fas fa-check mr-2"></i>
            パスワードを変更する
          </button>
        </form>
      </div>
    </div>
  `;
  
  document.getElementById('change-password-form').addEventListener('submit', (e) => handleChangePassword(e, isFirstTime));
}

/**
 * Handle change password
 */
async function handleChangePassword(e, isFirstTime) {
  e.preventDefault();
  
  const currentPassword = document.getElementById('current-password').value;
  const newPassword = document.getElementById('new-password').value;
  const confirmPassword = document.getElementById('confirm-password').value;
  const errorDiv = document.getElementById('change-password-error');
  
  if (newPassword !== confirmPassword) {
    errorDiv.textContent = 'パスワードが一致しません';
    errorDiv.classList.remove('hidden');
    return;
  }
  
  if (Array.from(newPassword).length < 15) {
    errorDiv.textContent = '新しいパスワードは15文字以上にしてください';
    errorDiv.classList.remove('hidden');
    return;
  }
  if (new TextEncoder().encode(newPassword).length > 72) {
    errorDiv.textContent = '新しいパスワードはUTF-8で72バイト以内にしてください';
    errorDiv.classList.remove('hidden');
    return;
  }

  try {
    const response = await axios.post(`${API_BASE}/api/auth/change-password`, {
      currentPassword,
      newPassword
    }, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      alert('パスワードを変更しました');
      currentUser.mustChangePassword = false;
      recordUserActivity();
      
      // Reload app with header and data
      renderHeader();
      await loadInitialData();
      await renderApp();
    } else {
      errorDiv.textContent = response.data.error || 'パスワード変更に失敗しました';
      errorDiv.classList.remove('hidden');
    }
  } catch (error) {
    errorDiv.textContent = error.response?.data?.error || 'パスワード変更に失敗しました';
    errorDiv.classList.remove('hidden');
  }
}

/**
 * Logout
 */
async function logout() {
  if (confirm('ログアウトしますか?')) {
    try {
      await axios.post(`${API_BASE}/api/auth/logout`, {}, {
        headers: {
          'Authorization': `Bearer ${sessionToken}`
        }
      });
    } catch (error) {
      console.error('Logout error:', error);
    }
    
    sessionToken = null;
    currentUser = null;
    currentTutorEmail = null;
    currentTutorName = null;
    localStorage.removeItem('sessionToken');
    showLoginPage();
  }
}


/**
 * ============================================
 * User Management Page (Admin Only)
 * ============================================
 */

/**
 * Render users management page
 */
async function renderUsersPage() {
  const content = document.getElementById('content');
  
  // Check if user is admin
  if (!currentUser || currentUser.role !== 'admin') {
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
        <i class="fas fa-exclamation-triangle text-red-600 text-4xl mb-4"></i>
        <h2 class="text-xl font-bold text-red-800 mb-2">アクセス拒否</h2>
        <p class="text-red-700">このページは管理者のみアクセスできます</p>
      </div>
    `;
    return;
  }
  
  // Show loading
  content.innerHTML = `
    <div class="text-center py-12">
      <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
      <p class="mt-4 text-gray-600">ユーザー一覧を読み込んでいます...</p>
    </div>
  `;
  
  try {
    // Include today's first click when an admin opens this list.
    await pendingUserActivity;
    // Fetch users
    const requestConfig = { headers: { 'Authorization': `Bearer ${sessionToken}` } };
    const response = await axios.get(`${API_BASE}/api/users`, requestConfig);
    
    const users = response.data.data;
    
    content.innerHTML = `
      <div class="bg-white rounded-lg shadow-md p-6">
        <div class="flex justify-between items-center mb-6">
          <h2 class="text-2xl font-bold text-gray-800">
            <i class="fas fa-users-cog mr-2 text-indigo-600"></i>
            ユーザー管理
          </h2>
          <div class="flex gap-2">
            <button data-discord-mapping-action="open" class="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
              <i class="fab fa-discord mr-2"></i>Discord紐付け確認
            </button>
            <button data-user-create-action="open" class="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition">
              <i class="fas fa-plus mr-2"></i>ユーザーを追加
            </button>
          </div>
        </div>

        <!-- Users table -->
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead>
              <tr class="bg-gray-50 border-b">
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">ID</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">メールアドレス</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">Tutor名</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">Tutor番号</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">権限</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">役職</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">予約URL</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">Discord設定</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">パスワード変更必須</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">最終ログイン</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700 whitespace-nowrap">最終操作日</th>
                <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">操作</th>
              </tr>
            </thead>
            <tbody>
              ${users.map(user => `
                <tr class="border-b hover:bg-gray-50">
                  <td class="px-4 py-3 text-sm">${user.id}</td>
                  <td class="px-4 py-3 text-sm">${user.email}</td>
                  <td class="px-4 py-3 text-sm">${user.tutor_name || '-'}</td>
                  <td class="px-4 py-3 text-sm font-mono text-gray-600">${user.tutor_number || '-'}</td>
                  <td class="px-4 py-3">
                    <select
                      class="px-2 py-1 border rounded text-sm ${getRoleBadgeClass(user.role)}"
                      data-user-update-action="role" data-user-update-id="${user.id}" data-user-update-previous="${escapeHtml(user.role)}"
                    >
                      <option value="admin" ${user.role === 'admin' ? 'selected' : ''}>管理者</option>
                      <option value="leader" ${user.role === 'leader' ? 'selected' : ''}>リーダー</option>
                      <option value="crew" ${user.role === 'crew' ? 'selected' : ''}>クルー</option>
                    </select>
                  </td>
                  <td class="px-4 py-3">
                    <select
                      class="px-2 py-1 border rounded text-sm ${getJobTitleBadgeClass(user.job_title)}"
                      data-user-update-action="job-title" data-user-update-id="${user.id}" data-user-update-previous="${escapeHtml(user.job_title || '')}"
                    >
                      <option value="" ${!user.job_title ? 'selected' : ''}>未設定</option>
                      <option value="マネージャー" ${user.job_title === 'マネージャー' ? 'selected' : ''}>マネージャー</option>
                      <option value="統括" ${user.job_title === '統括' ? 'selected' : ''}>統括</option>
                      <option value="リーダー" ${user.job_title === 'リーダー' ? 'selected' : ''}>リーダー</option>
                      <option value="クルー" ${user.job_title === 'クルー' ? 'selected' : ''}>クルー</option>
                      <option value="部署移動" ${user.job_title === '部署移動' ? 'selected' : ''}>部署移動</option>
                      <option value="契約解除" ${user.job_title === '契約解除' ? 'selected' : ''}>契約解除</option>
                    </select>
                  </td>
                  <td class="px-4 py-3">
                    ${user.tutor_name ? `
                      <button
                        data-user-id="${user.id}"
                        data-email="${escapeHtml(user.email).replace(/"/g, '&quot;')}"
                        data-tutor-name="${escapeHtml(user.tutor_name).replace(/"/g, '&quot;')}"
                        data-regular-url="${escapeHtml(user.funnel_regular_booking_url || '').replace(/"/g, '&quot;')}"
                        data-pro-url="${escapeHtml(user.funnel_pro_booking_url || '').replace(/"/g, '&quot;')}"
                        data-additional-url="${escapeHtml(user.additional_lesson_url || '').replace(/"/g, '&quot;')}"
                        data-booking-prepare-action="open"
                        class="px-3 py-1 bg-teal-600 text-white rounded text-sm hover:bg-teal-700 transition whitespace-nowrap"
                        title="Tutor別の予約URLを編集"
                      >
                        <i class="fas fa-link mr-1"></i>
                        ${user.funnel_regular_booking_url || user.funnel_pro_booking_url || user.additional_lesson_url ? '設定済み' : '未設定'}
                      </button>
                    ` : '<span class="text-xs text-gray-400">Tutor未紐付け</span>'}
                  </td>
                  <td class="px-4 py-3">
                    <button 
                      data-discord-prepare-action="open" data-discord-user-id="${user.id}"
                      class="px-3 py-1 bg-indigo-500 text-white rounded text-sm hover:bg-indigo-600 transition"
                      title="Discord設定を編集"
                    >
                      <i class="fab fa-discord mr-1"></i>
                      ${user.has_discord_webhook || user.has_discord_user_id ? '設定済み' : '未設定'}
                    </button>
                    ${user.tutor_name ? `<label class="flex items-center gap-2 mt-2 text-xs" title="担当生徒の12時間未返信通知。OFFでTutor・管理側の両方を停止"><input type="checkbox" ${user.discord_reply_alerts_enabled !== false ? 'checked' : ''} data-user-update-action="reply-alerts" data-user-update-id="${user.id}" data-user-update-previous="${user.discord_reply_alerts_enabled !== false ? 'true' : 'false'}">未返信通知</label>` : '<div class="text-xs text-gray-400 mt-2">未返信通知：Tutor未紐付け</div>'}
                  </td>
                  <td class="px-4 py-3 text-sm">
                    ${user.must_change_password ? '<span class="text-orange-600">はい</span>' : '<span class="text-gray-500">いいえ</span>'}
                  </td>
                  <td class="px-4 py-3 text-sm text-gray-600">
                    ${user.last_login ? new Date(user.last_login).toLocaleString('ja-JP') : '-'}
                  </td>
                  <td class="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">
                    ${escapeHtml(user.last_activity_date || '-')}
                  </td>
                  <td class="px-4 py-3">
                    <button 
                      onclick="resetUserPassword(${user.id}, '${user.email}')"
                      class="px-3 py-1 bg-yellow-500 text-white rounded text-sm hover:bg-yellow-600 transition mr-2"
                      title="パスワードを初期化"
                    >
                      <i class="fas fa-key"></i>
                    </button>
                    <button 
                      onclick="deleteUser(${user.id}, '${user.email}')"
                      class="px-3 py-1 bg-red-500 text-white rounded text-sm hover:bg-red-600 transition"
                      title="ユーザーを削除"
                    >
                      <i class="fas fa-trash"></i>
                    </button>
                  </td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
    
  } catch (error) {
    console.error('Failed to load users:', error);
    console.error('Error details:', error.response?.data);
    const errorMessage = error.response?.data?.error || error.message || '不明なエラー';
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
        <i class="fas fa-exclamation-circle text-red-600 text-4xl mb-4"></i>
        <h2 class="text-xl font-bold text-red-800 mb-2">エラー</h2>
        <p class="text-red-700 mb-2">ユーザー一覧の読み込みに失敗しました</p>
        <p class="text-sm text-red-600">${errorMessage}</p>
        <button onclick="renderUsersPage()" class="mt-4 px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition">
          <i class="fas fa-sync-alt mr-2"></i>再試行
        </button>
      </div>
    `;
  }
}

function showEditBookingLinksModal(button) {
  const { userId, email, tutorName, regularUrl, proUrl, additionalUrl } = button.dataset;
  const modal = document.createElement('div');
  modal.id = 'edit-booking-links-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full mx-4 max-h-[90vh] overflow-y-auto">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-link mr-2 text-teal-600"></i>予約URL設定
        </h2>
        <button type="button" data-booking-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      <form id="edit-booking-links-form" class="p-6 space-y-5">
        <input type="hidden" id="booking-links-user-id" value="${escapeHtml(userId).replace(/"/g, '&quot;')}">
        <input type="hidden" id="booking-links-original-regular-url" value="${escapeHtml(regularUrl || '').replace(/"/g, '&quot;')}">
        <input type="hidden" id="booking-links-original-pro-url" value="${escapeHtml(proUrl || '').replace(/"/g, '&quot;')}">
        <input type="hidden" id="booking-links-original-additional-url" value="${escapeHtml(additionalUrl || '').replace(/"/g, '&quot;')}">
        <div class="bg-teal-50 border border-teal-200 rounded-lg p-4 text-sm text-teal-900">
          <strong>${escapeHtml(tutorName)}</strong>（${escapeHtml(email)}）の予約URL
        </div>
          <p class="text-sm text-gray-600">通常・PROの予約URLを含むDiscordの手動投稿は投稿日が属する月に、自動送信した予約案内は対象のレッスン月に「予約リンク送付済み」として反映します。</p>
        <div>
          <label for="booking-links-regular-url" class="block text-sm font-semibold text-gray-700 mb-1">通常レッスン予約URL</label>
          <input id="booking-links-regular-url" type="url" value="${escapeHtml(regularUrl || '').replace(/"/g, '&quot;')}"
            placeholder="https://..." class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500">
        </div>
        <div>
          <label for="booking-links-pro-url" class="block text-sm font-semibold text-gray-700 mb-1">PROプランレッスン予約URL</label>
          <input id="booking-links-pro-url" type="url" value="${escapeHtml(proUrl || '').replace(/"/g, '&quot;')}"
            placeholder="https://..." class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500">
        </div>
        <div>
          <label for="booking-links-additional-url" class="block text-sm font-semibold text-gray-700 mb-1">追加レッスンURL</label>
          <input id="booking-links-additional-url" type="url" value="${escapeHtml(additionalUrl || '').replace(/"/g, '&quot;')}"
            placeholder="https://..." class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-teal-500">
        </div>
        <div class="border-t pt-4">
          <h3 class="text-sm font-bold text-gray-800"><i class="fas fa-history mr-2 text-gray-500"></i>変更履歴</h3>
          <div id="booking-links-history" class="mt-2 text-sm text-gray-500">
            <i class="fas fa-spinner fa-spin mr-1"></i>読み込み中...
          </div>
        </div>
        <div class="flex justify-end gap-3 pt-4 border-t">
          <button type="button" data-booking-prepare-action="close" class="px-5 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300">キャンセル</button>
          <button type="submit" class="px-5 py-2 bg-teal-600 text-white font-semibold rounded-lg hover:bg-teal-700">
            <i class="fas fa-save mr-2"></i>保存
          </button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(modal);
  document.getElementById('edit-booking-links-form').addEventListener('submit', saveTutorBookingLinks);
  loadTutorBookingLinkHistory(userId);
}

function closeEditBookingLinksModal() {
  document.getElementById('edit-booking-links-modal')?.remove();
}

async function loadTutorBookingLinkHistory(userId) {
  const container = document.getElementById('booking-links-history');
  if (!container) return;
  try {
    const response = await axios.get(
      `${API_BASE}/api/users/${userId}/booking-links/history`,
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    const history = response.data.data || [];
    if (history.length === 0) {
      container.innerHTML = '<div class="rounded-lg bg-gray-50 px-3 py-3 text-gray-500">保存済みの変更履歴はありません</div>';
      return;
    }
    container.innerHTML = `
      <div class="max-h-48 overflow-y-auto space-y-2">
        ${history.map(item => `
          <div class="rounded-lg border border-gray-200 bg-gray-50 px-3 py-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-xs font-semibold text-gray-600">${escapeHtml(formatDateTime(item.changed_at))}・${escapeHtml(item.changed_by || 'system')}</span>
              <button type="button"
                data-regular-url="${escapeHtml(item.new_regular_url || '').replace(/"/g, '&quot;')}"
                data-pro-url="${escapeHtml(item.new_pro_url || '').replace(/"/g, '&quot;')}"
                data-additional-url="${escapeHtml(item.new_additional_url || '').replace(/"/g, '&quot;')}"
                data-booking-prepare-action="restore"
                class="text-xs font-semibold text-teal-700 hover:text-teal-900">
                <i class="fas fa-undo mr-1"></i>この時点の値を入力
              </button>
            </div>
            <div class="mt-1 text-xs text-gray-600 break-all">通常: ${escapeHtml(item.new_regular_url || '未設定')}</div>
            <div class="mt-0.5 text-xs text-gray-600 break-all">PRO: ${escapeHtml(item.new_pro_url || '未設定')}</div>
            <div class="mt-0.5 text-xs text-gray-600 break-all">追加: ${escapeHtml(item.new_additional_url || '未設定')}</div>
          </div>
        `).join('')}
      </div>`;
  } catch (error) {
    console.error('予約URL変更履歴の取得エラー');
    container.innerHTML = `<div class="rounded-lg bg-red-50 px-3 py-3 text-red-700">${escapeHtml(error.response?.data?.error || '変更履歴を取得できませんでした')}</div>`;
  }
}

function restoreTutorBookingLinksFromHistory(button) {
  document.getElementById('booking-links-regular-url').value = button.dataset.regularUrl || '';
  document.getElementById('booking-links-pro-url').value = button.dataset.proUrl || '';
  document.getElementById('booking-links-additional-url').value = button.dataset.additionalUrl || '';
  showNotification('履歴の値を入力欄へ反映しました。保存すると確定します', 'info');
}

async function saveTutorBookingLinks(event) {
  event.preventDefault();
  const userId = document.getElementById('booking-links-user-id').value;
  const regularUrl = document.getElementById('booking-links-regular-url').value.trim();
  const proUrl = document.getElementById('booking-links-pro-url').value.trim();
  const additionalUrl = document.getElementById('booking-links-additional-url').value.trim();
  const originalRegularUrl = document.getElementById('booking-links-original-regular-url').value.trim();
  const originalProUrl = document.getElementById('booking-links-original-pro-url').value.trim();
  const originalAdditionalUrl = document.getElementById('booking-links-original-additional-url').value.trim();
  const clearedLabels = [];
  if (originalRegularUrl && !regularUrl) clearedLabels.push('通常レッスン予約URL');
  if (originalProUrl && !proUrl) clearedLabels.push('PROプランレッスン予約URL');
  if (originalAdditionalUrl && !additionalUrl) clearedLabels.push('追加レッスンURL');
  if (clearedLabels.length > 0 && !confirm(`${clearedLabels.join('・')}を未設定にします。よろしいですか？`)) {
    return;
  }
  try {
    await axios.put(
      `${API_BASE}/api/users/${userId}/booking-links`,
      { regularUrl, proUrl, additionalUrl },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    showNotification('予約URL設定を保存しました', 'success');
    closeEditBookingLinksModal();
    await renderUsersPage();
  } catch (error) {
    console.error('予約URL設定の保存エラー:', error);
    showNotification(error.response?.data?.error || '予約URL設定の保存に失敗しました', 'error');
  }
}

/**
 * Get role badge class
 */
function getRoleBadgeClass(role) {
  switch(role) {
    case 'admin': return 'bg-red-100 text-red-800 border-red-300';
    case 'leader': return 'bg-blue-100 text-blue-800 border-blue-300';
    case 'crew': return 'bg-gray-100 text-gray-800 border-gray-300';
    default: return 'bg-gray-100 text-gray-800 border-gray-300';
  }
}

/**
 * Get job title badge class
 */
function getJobTitleBadgeClass(jobTitle) {
  switch(jobTitle) {
    case 'マネージャー': return 'bg-purple-100 text-purple-800 border-purple-300';
    case '統括':       return 'bg-indigo-100 text-indigo-800 border-indigo-300';
    case 'リーダー':   return 'bg-blue-100 text-blue-800 border-blue-300';
    case 'クルー':     return 'bg-green-100 text-green-800 border-green-300';
    case '部署移動':   return 'bg-yellow-100 text-yellow-800 border-yellow-300';
    case '契約解除':   return 'bg-red-100 text-red-800 border-red-300';
    default:           return 'bg-gray-100 text-gray-600 border-gray-300';
  }
}

/**
 * Show create user modal
 */
function showCreateUserModal() {
  const modal = document.createElement('div');
  modal.id = 'create-user-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-md w-full mx-4">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-user-plus mr-2 text-indigo-600"></i>ユーザーを追加
        </h2>
        <button data-user-create-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      
      <form id="create-user-form" class="p-6 space-y-4">
        <div>
          <label class="block text-sm font-medium text-gray-700 mb-2">
            メールアドレス
          </label>
          <input 
            type="email" 
            id="create-user-email" 
            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent" 
            required
          />
          <p class="text-xs text-gray-500 mt-1">Tutorテーブルのメールアドレスと照合されます</p>
        </div>
        
        <div>
          <label class="block text-sm font-medium text-gray-700 mb-2">
            権限
          </label>
          <select 
            id="create-user-role" 
            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            required
          >
            <option value="crew">クルー</option>
            <option value="leader">リーダー</option>
            <option value="admin">管理者</option>
          </select>
        </div>
        
        <div class="bg-blue-50 border border-blue-200 rounded-lg p-3">
          <p class="text-sm text-blue-800">
            <i class="fas fa-info-circle mr-2"></i>
            ランダムな仮パスワードを発行し、作成後に管理者へ表示します
          </p>
        </div>
        
        <div id="create-user-error" class="hidden text-red-600 text-sm"></div>
        
        <div class="flex gap-2">
          <button 
            type="button"
            data-user-create-action="close"
            class="flex-1 px-4 py-2 bg-gray-300 text-gray-700 rounded-lg hover:bg-gray-400 transition"
          >
            キャンセル
          </button>
          <button 
            type="submit"
            class="flex-1 px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition"
          >
            <i class="fas fa-plus mr-2"></i>追加する
          </button>
        </div>
      </form>
    </div>
  `;
  
  document.body.appendChild(modal);
  document.getElementById('create-user-form').addEventListener('submit', handleCreateUser);
}

/**
 * Close create user modal
 */
function closeCreateUserModal() {
  const modal = document.getElementById('create-user-modal');
  if (modal) {
    modal.remove();
  }
}

/**
 * Handle create user
 */
async function handleCreateUser(e) {
  e.preventDefault();
  
  const email = document.getElementById('create-user-email').value;
  const role = document.getElementById('create-user-role').value;
  const errorDiv = document.getElementById('create-user-error');
  
  try {
    const response = await axios.post(`${API_BASE}/api/users`, {
      email,
      role
    }, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      showIssuedTemporaryPassword(response.data);
      closeCreateUserModal();
      await renderUsersPage();
    } else {
      errorDiv.textContent = response.data.error;
      errorDiv.classList.remove('hidden');
    }
  } catch (error) {
    errorDiv.textContent = error.response?.data?.error || 'ユーザー作成に失敗しました';
    errorDiv.classList.remove('hidden');
  }
}

/**
 * Update user role
 */
async function updateUserRole(userId, newRole, input) {
  return saveUserFieldUpdate('role', userId, newRole, input);
}

async function updateUserReplyAlerts(userId, input) {
  return saveUserFieldUpdate('reply-alerts', userId, input?.checked, input);
}

async function updateUserJobTitle(userId, newJobTitle, input) {
  return saveUserFieldUpdate('job-title', userId, newJobTitle, input);
}

/**
 * Reset user password and display credentials shared with the create-user flow.
 */
function showIssuedTemporaryPassword(data) {
  if (typeof data.temporaryPassword !== 'string' || !data.temporaryPassword) {
    alert(data.message);
    return;
  }

  const dialog = document.createElement('dialog');
  dialog.id = 'issued-password-dialog';
  dialog.setAttribute('aria-labelledby', 'issued-password-title');
  dialog.className = 'w-11/12 max-w-lg rounded-xl bg-white p-6 text-gray-900 shadow-xl backdrop:bg-gray-900/50';
  dialog.innerHTML = `
    <h2 id="issued-password-title" class="text-lg font-bold"></h2>
    <label for="issued-password" class="mt-5 block text-sm font-semibold">仮パスワード</label>
    <input id="issued-password" type="text" readonly autofocus autocomplete="off" spellcheck="false"
      class="mt-2 w-full rounded-lg border border-gray-300 bg-gray-50 px-3 py-3 font-mono text-base select-all">
    <p role="status" class="mt-2 text-sm text-gray-700"></p>
    <p class="my-4 text-sm text-gray-600">閉じると再表示できません。安全な方法で本人に伝えてください。次回ログイン時に変更が必要です。</p>
    <form method="dialog" class="flex flex-wrap justify-end gap-3">
      <button type="submit" class="rounded-lg border border-gray-300 px-4 py-2 hover:bg-gray-50">閉じる</button>
      <button type="button" class="rounded-lg bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700">仮パスワードをコピー</button>
    </form>`;
  const field = dialog.querySelector('input');
  const status = dialog.querySelector('[role="status"]');
  dialog.querySelector('h2').textContent = data.message;
  field.value = data.temporaryPassword;
  field.addEventListener('click', () => field.select());
  dialog.querySelector('button[type="button"]').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(field.value);
      status.textContent = 'コピーしました。';
    } catch {
      field.focus();
      field.select();
      status.textContent = '自動コピーできませんでした。選択した仮パスワードを手動でコピーしてください。';
    }
  });
  dialog.addEventListener('close', () => {
    field.value = '';
    dialog.remove();
  }, { once: true });
  document.body.appendChild(dialog);
  dialog.showModal();
  field.select();
}

async function resetUserPassword(userId, email) {
  if (!confirm(`${email} のランダムな仮パスワードを発行しますか？\n次回ログイン時にパスワード変更が必須となります。`)) {
    return;
  }
  
  try {
    const response = await axios.post(`${API_BASE}/api/auth/reset-password`, {
      userId
    }, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      showIssuedTemporaryPassword(response.data);
      await renderUsersPage();
    } else {
      alert('エラー: ' + response.data.error);
    }
  } catch (error) {
    alert('パスワードリセットに失敗しました: ' + (error.response?.data?.error || error.message));
  }
}

/**
 * Delete user
 */
async function deleteUser(userId, email) {
  if (!confirm(`本当に ${email} を削除しますか？\nこの操作は取り消せません。`)) {
    return;
  }
  
  try {
    const response = await axios.delete(`${API_BASE}/api/users/${userId}`, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      alert(response.data.message);
      await renderUsersPage();
    } else {
      alert('エラー: ' + response.data.error);
    }
  } catch (error) {
    alert('ユーザー削除に失敗しました: ' + (error.response?.data?.error || error.message));
  }
}

/**
 * Show edit Discord settings modal
 */
let discordSettingsRequestState = null;

function discordSettingsCanSave() {
  const state = discordSettingsRequestState;
  return state?.ready && state.token === sessionToken && currentUser?.role === 'admin' && currentPage === 'users' &&
    state.modal.isConnected && document.getElementById('edit-discord-modal') === state.modal;
}

async function showEditDiscordModal(userId) {
  if (!currentUser || currentUser.role !== 'admin' || !sessionToken || currentPage !== 'users') return;
  closeEditDiscordModal();
  const requestToken = sessionToken;
  const modal = document.createElement('div');
  modal.id = 'edit-discord-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full mx-4">
      <div class="flex justify-between items-center p-6 border-b">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fab fa-discord mr-2 text-indigo-600"></i>Discord設定を編集
        </h2>
        <button data-discord-prepare-action="close" class="text-gray-500 hover:text-gray-700">
          <i class="fas fa-times text-2xl"></i>
        </button>
      </div>
      
      <p id="discord-settings-status" class="px-6 text-sm text-gray-600">設定を読み込んでいます...</p>
      <form id="edit-discord-form" class="p-6 space-y-6">
        <input type="hidden" id="discord-user-id-field" value="">
        
        <!-- User info -->
        <div class="bg-blue-50 border border-blue-200 rounded-lg p-4">
          <p class="text-sm text-blue-800">
            <i class="fas fa-info-circle mr-2"></i>
            <strong id="discord-settings-email"></strong> のDiscord設定
          </p>
        </div>
        
        <!-- Discord Webhook URL -->
        <div>
          <label class="block text-sm font-medium text-gray-700 mb-2">
            <i class="fas fa-link mr-2"></i>Discord Webhook URL
          </label>
          <input 
            type="url" 
            id="discord-webhook-url" 
            value=""
            placeholder="https://discord.com/api/webhooks/..."
            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
          >
          <p class="mt-2 text-xs text-gray-500">
            <i class="fas fa-question-circle mr-1"></i>
            Discord チャンネルの設定から Webhook URL を取得してください
          </p>
        </div>
        
        <!-- Discord User ID -->
        <div>
          <label class="block text-sm font-medium text-gray-700 mb-2">
            <i class="fas fa-user mr-2"></i>Discord User ID
          </label>
          <input 
            type="text" 
            id="discord-user-id-input" 
            value=""
            placeholder="123456789012345678"
            class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
          >
          <p class="mt-2 text-xs text-gray-500">
            <i class="fas fa-question-circle mr-1"></i>
            Discord で開発者モードを有効にし、ユーザーを右クリックして「IDをコピー」
          </p>
        </div>
        
        <!-- Buttons -->
        <div class="flex justify-end gap-3 pt-4 border-t">
          <button 
            type="button" 
            data-discord-prepare-action="close"
            class="px-6 py-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 transition"
          >
            キャンセル
          </button>
          <button 
            type="submit" id="discord-settings-save" disabled
            class="px-6 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition"
          >
            <i class="fas fa-save mr-2"></i>保存
          </button>
        </div>
      </form>
    </div>
  `;
  
  document.body.appendChild(modal);
  const state = { modal, token: requestToken, ready: false };
  discordSettingsRequestState = state;
  
  // Handle form submission
  document.getElementById('edit-discord-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (discordSettingsCanSave()) await saveDiscordSettings();
  });
  try {
    const response = await axios.get(`${API_BASE}/api/users/${userId}/discord`, {
      headers: { Authorization: `Bearer ${requestToken}` }
    });
    if (discordSettingsRequestState !== state || requestToken !== sessionToken || currentUser?.role !== 'admin' ||
        currentPage !== 'users' || !modal.isConnected || document.getElementById('edit-discord-modal') !== modal) return;
    const data = response.data.data;
    if (!response.data.success || !data || String(data.id) !== String(userId)) throw new Error('Invalid settings response');
    document.getElementById('discord-user-id-field').value = String(data.id);
    document.getElementById('discord-settings-email').textContent = data.email || '';
    document.getElementById('discord-webhook-url').value = data.discord_webhook_url || '';
    document.getElementById('discord-user-id-input').value = data.discord_user_id || '';
    document.getElementById('discord-settings-status').textContent = '';
    state.ready = true;
    document.getElementById('discord-settings-save').disabled = false;
  } catch {
    if (discordSettingsRequestState === state && requestToken === sessionToken && currentUser?.role === 'admin' &&
        modal.isConnected && document.getElementById('edit-discord-modal') === modal) {
      document.getElementById('discord-settings-status').textContent = '設定を取得できませんでした。閉じてから再度お試しください。';
    }
  }
}

/**
 * Close edit Discord modal
 */
function closeEditDiscordModal() {
  discordSettingsRequestState = null;
  for (const id of ['discord-webhook-url', 'discord-user-id-input']) {
    const input = document.getElementById(id);
    if (input) input.value = '';
  }
  const modal = document.getElementById('edit-discord-modal');
  if (modal) {
    modal.remove();
  }
}

/**
 * Save Discord settings
 */
async function saveDiscordSettings() {
  if (!discordSettingsCanSave()) return;
  const userId = document.getElementById('discord-user-id-field').value;
  const webhookUrl = document.getElementById('discord-webhook-url').value.trim();
  const discordUserId = document.getElementById('discord-user-id-input').value.trim();
  
  try {
    const response = await axios.put(`${API_BASE}/api/users/${userId}/discord`, {
      discord_webhook_url: webhookUrl || null,
      discord_user_id: discordUserId || null
    }, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    if (response.data.success) {
      alert('Discord設定を保存しました');
      closeEditDiscordModal();
      await renderUsersPage();
    } else {
      alert('エラー: ' + response.data.error);
    }
  } catch (error) {
    alert('Discord設定の保存に失敗しました: ' + (error.response?.data?.error || error.message));
  }
}

/**
 * Check Discord mapping for tutors and leaders
 */
async function checkDiscordMapping() {
  if (!currentUser || currentUser.role !== 'admin' || !sessionToken) return;
  const mappingToken = sessionToken;
  const mappingContent = document.getElementById('content');
  let loadingModal;
  try {
    document.getElementById('discord-mapping-modal')?.remove();
    // Show loading modal
    loadingModal = document.createElement('div');
    loadingModal.id = 'discord-mapping-modal';
    loadingModal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
    loadingModal.innerHTML = `
      <div class="bg-white rounded-lg shadow-xl max-w-6xl w-full mx-4 max-h-[90vh] overflow-hidden">
        <div class="flex justify-between items-center p-6 border-b">
          <h2 class="text-2xl font-bold text-gray-800">
            <i class="fab fa-discord mr-2 text-indigo-600"></i>Discord紐付け確認
          </h2>
          <button data-discord-mapping-action="close" class="text-gray-500 hover:text-gray-700">
            <i class="fas fa-times text-2xl"></i>
          </button>
        </div>
        
        <div class="p-6 text-center">
          <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
          <p class="mt-4 text-gray-600">データを読み込んでいます...</p>
        </div>
      </div>
    `;
    
    document.body.appendChild(loadingModal);
    
    // Fetch mapping data
    const response = await axios.get(`${API_BASE}/api/lesson-report-reminder/check-mapping`, { headers: { Authorization: `Bearer ${mappingToken}` } });
    if (mappingToken !== sessionToken || currentUser?.role !== 'admin' || currentPage !== 'users' || document.getElementById('content') !== mappingContent || document.getElementById('discord-mapping-modal') !== loadingModal) { loadingModal.remove(); return; }
    const data = response.data.data;
    
    // Build summary HTML
    const summaryHtml = `
      <div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-6">
        <div class="bg-blue-50 p-4 rounded-lg">
          <div class="text-sm text-blue-600 mb-1">アクティブTutor</div>
          <div class="text-2xl font-bold text-blue-800">${data.summary.total_active_tutors}</div>
        </div>
        <div class="bg-green-50 p-4 rounded-lg">
          <div class="text-sm text-green-600 mb-1">Discord設定済み</div>
          <div class="text-2xl font-bold text-green-800">${data.summary.tutors_with_discord}</div>
        </div>
        <div class="bg-red-50 p-4 rounded-lg">
          <div class="text-sm text-red-600 mb-1">Discord未設定</div>
          <div class="text-2xl font-bold text-red-800">${data.summary.tutors_without_discord}</div>
        </div>
        <div class="bg-purple-50 p-4 rounded-lg">
          <div class="text-sm text-purple-600 mb-1">リーダー数</div>
          <div class="text-2xl font-bold text-purple-800">${data.summary.total_leaders}</div>
        </div>
      </div>
      
      <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-4 mb-6">
        <h3 class="font-semibold text-yellow-800 mb-2">
          <i class="fas fa-calendar-day mr-2"></i>前日のレッスン (${data.summary.yesterday_date})
        </h3>
        ${data.summary.yesterday_lessons.length === 0 ? '<p class="text-sm text-yellow-700">前日のレッスンはありません</p>' : `
          <div class="space-y-2">
            ${data.summary.yesterday_lessons.map(lesson => `
              <div class="text-sm text-yellow-800">
                <strong>${escapeHtml(lesson.tutor_name || lesson.homeroom_tutor)}</strong>: ${lesson.lesson_count}件
                ${lesson.tutor_email ? `(${escapeHtml(lesson.tutor_email)})` : ''}
                ${lesson.team ? `[${escapeHtml(lesson.team)}]` : ''}
              </div>
            `).join('')}
          </div>
        `}
      </div>
    `;
    
    // Build tutor mapping table
    const tutorTableHtml = `
      <div class="overflow-y-auto max-h-96">
        <table class="w-full text-sm">
          <thead class="bg-gray-50 sticky top-0">
            <tr>
              <th class="px-3 py-2 text-left font-semibold text-gray-700">Tutor名</th>
              <th class="px-3 py-2 text-left font-semibold text-gray-700">メール</th>
              <th class="px-3 py-2 text-left font-semibold text-gray-700">チーム</th>
              <th class="px-3 py-2 text-center font-semibold text-gray-700">Discord設定</th>
              <th class="px-3 py-2 text-left font-semibold text-gray-700">チームリーダー</th>
              <th class="px-3 py-2 text-center font-semibold text-gray-700">通知</th>
            </tr>
          </thead>
          <tbody>
            ${data.tutor_mapping.map(tutor => `
              <tr class="border-b hover:bg-gray-50">
                <td class="px-3 py-2">${escapeHtml(tutor.tutor_name)}</td>
                <td class="px-3 py-2 text-xs">${escapeHtml(tutor.email || '-')}</td>
                <td class="px-3 py-2">
                  <span class="px-2 py-1 bg-blue-100 text-blue-800 rounded text-xs">
                    ${escapeHtml(tutor.team || '-')}
                  </span>
                </td>
                <td class="px-3 py-2 text-center">
                  ${tutor.has_discord_webhook 
                    ? '<span class="text-green-600"><i class="fas fa-check-circle"></i> 設定済み</span>' 
                    : '<span class="text-red-600"><i class="fas fa-times-circle"></i> 未設定</span>'}
                </td>
                <td class="px-3 py-2">
                  ${tutor.team_leaders.length > 0 
                    ? tutor.team_leaders.map(leader => `
                        <div class="text-xs mb-1">
                          <span class="font-medium">${escapeHtml(leader.tutor_name || leader.email)}</span>
                          <span class="text-gray-500">(${escapeHtml(leader.role)})</span>
                          ${leader.has_webhook 
                            ? '<i class="fas fa-check text-green-600 ml-1"></i>' 
                            : '<i class="fas fa-times text-red-600 ml-1"></i>'}
                        </div>
                      `).join('')
                    : '<span class="text-gray-400 text-xs">リーダーなし</span>'}
                </td>
                <td class="px-3 py-2 text-center">
                  ${tutor.will_receive_notifications 
                    ? '<span class="text-green-600 font-semibold">○</span>' 
                    : '<span class="text-red-600 font-semibold">×</span>'}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
    
    // Update modal content
    loadingModal.innerHTML = `
      <div class="bg-white rounded-lg shadow-xl max-w-6xl w-full mx-4 max-h-[90vh] overflow-hidden flex flex-col">
        <div class="flex justify-between items-center p-6 border-b">
          <h2 class="text-2xl font-bold text-gray-800">
            <i class="fab fa-discord mr-2 text-indigo-600"></i>Discord紐付け確認
          </h2>
          <button data-discord-mapping-action="close" class="text-gray-500 hover:text-gray-700">
            <i class="fas fa-times text-2xl"></i>
          </button>
        </div>
        
        <div class="p-6 overflow-y-auto">
          ${summaryHtml}
          
          <h3 class="text-lg font-bold text-gray-800 mb-4">
            <i class="fas fa-list mr-2"></i>Tutor一覧とDiscord設定
          </h3>
          
          ${tutorTableHtml}
        </div>
        
        <div class="p-4 border-t bg-gray-50 flex justify-end">
          <button 
            data-discord-mapping-action="close"
            class="px-6 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition"
          >
            閉じる
          </button>
        </div>
      </div>
    `;
    
  } catch (error) {
    if (mappingToken !== sessionToken || currentUser?.role !== 'admin' || currentPage !== 'users' || document.getElementById('content') !== mappingContent || document.getElementById('discord-mapping-modal') !== loadingModal) { loadingModal?.remove(); return; }
    console.error('Discord mapping check failed');
    alert('Discord紐付け確認に失敗しました');
    closeDiscordMappingModal();
  }
}

/**
 * Close Discord mapping modal
 */
function closeDiscordMappingModal() {
  const modal = document.getElementById('discord-mapping-modal');
  if (modal) {
    modal.remove();
  }
}

/**
 * Get Notion name from tutor name
 */
function getTutorNotionName(tutorName) {
  if (!tutorName) return null;
  
  // Find matching tutor by tutor_name
  const tutor = tutors.find(t => t.tutor_name === tutorName);
  
  if (tutor && tutor.notion_name) {
    return tutor.notion_name;
  }
  
  return null;
}

// Change extension tutor for badge display
function changeExtensionTutor(tutorName) {
  selectedExtensionTutor = tutorName;
  updateExtensionBadges();
  // Reload page to show updated stats
  renderExtensionsPage();
}

// Render Extensions Management Page
async function renderExtensionsPage() {
  const content = document.getElementById('content');
  
  // Show loading
  content.innerHTML = `
    <div class="text-center py-12">
      <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
      <p class="mt-4 text-gray-600">延長管理データを読み込んでいます...</p>
    </div>
  `;

  try {
    // Fetch statistics
    const statsRes = await axios.get('/api/extensions/stats');
    const tutorRes = await axios.get('/api/extensions/by-tutor');
    const teamRes = await axios.get('/api/extensions/by-team');
    
    if (!statsRes.data.success || !tutorRes.data.success || !teamRes.data.success) {
      throw new Error('データの取得に失敗しました');
    }

    const stats = statsRes.data.data;
    const tutorList = tutorRes.data.data;
    const teamList = teamRes.data.data;
    
    // Store tutor stats globally
    extensionTutorStats = tutorList;
    
    // Check if user is leader or admin
    const canSelectTutor = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader');
    
    // Set default selected tutor to current user's tutor
    if (!selectedExtensionTutor && currentTutorName) {
      selectedExtensionTutor = currentTutorName;
    }
    
    // Find current tutor's stats
    const currentTutorStats = tutorList.find(t => t.tutorName === selectedExtensionTutor);

    content.innerHTML = `
      <div class="space-y-6">
        <!-- Page Title -->
        <div class="bg-gradient-to-r from-purple-600 to-indigo-600 text-white rounded-lg shadow-lg p-6">
          <div class="flex justify-between items-center">
            <div>
              <h2 class="text-3xl font-bold">
                <i class="fas fa-sync-alt mr-3"></i>延長管理
              </h2>
              <p class="mt-2 text-purple-100">生徒の延長審査状況とTutor別ヒアリング対象を管理します</p>
            </div>
            ${canSelectTutor ? `
              <div class="bg-white/10 backdrop-blur-sm rounded-lg p-3">
                <label class="text-sm text-purple-100 block mb-1">Tutor選択</label>
                <select id="extension-tutor-select" class="px-3 py-2 rounded bg-white text-gray-800 font-semibold min-w-[150px]" data-extension-stats-tutor>
                  ${tutorList.map(t => `
                    <option value="${t.tutorName}" ${t.tutorName === selectedExtensionTutor ? 'selected' : ''}>
                      ${t.tutorName}
                    </option>
                  `).join('')}
                </select>
                <p class="text-xs text-purple-100 mt-1">※バッジ表示用</p>
              </div>
            ` : ''}
          </div>
        </div>
        
        ${currentTutorStats ? `
        <!-- Current Tutor Badge Stats -->
        <div class="bg-gradient-to-r from-orange-500 to-red-600 text-white rounded-lg shadow-lg p-6">
          <h3 class="text-xl font-bold mb-4">
            <i class="fas fa-user-check mr-2"></i>${selectedExtensionTutor} の未完了タスク
          </h3>
          <div class="grid grid-cols-2 gap-4">
            <div class="bg-white/20 backdrop-blur-sm rounded-lg p-4">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm text-orange-100 mb-1">ヒアリング未完了</div>
                  <div class="text-3xl font-bold">${currentTutorStats.hearingIncompleteCount}人</div>
                </div>
                <div class="bg-orange-500 text-white rounded-full h-12 w-12 flex items-center justify-center text-xl font-bold">
                  ${currentTutorStats.hearingIncompleteCount}
                </div>
              </div>
              <div class="text-xs text-orange-100 mt-2">
                対象: ${currentTutorStats.hearingTargetCount}人 / 通算4・10・16ヶ月目、PRO継続4・10・16ヶ月目
              </div>
            </div>
            <div class="bg-white/20 backdrop-blur-sm rounded-lg p-4">
              <div class="flex items-center justify-between">
                <div>
                  <div class="text-sm text-red-100 mb-1">審査未完了</div>
                  <div class="text-3xl font-bold">${currentTutorStats.examIncompleteCount}人</div>
                </div>
                <div class="bg-red-600 text-white rounded-full h-12 w-12 flex items-center justify-center text-xl font-bold">
                  ${currentTutorStats.examIncompleteCount}
                </div>
              </div>
              <div class="text-xs text-red-100 mt-2">
                対象: ${currentTutorStats.examTargetCount}人 / 通算5・11・17ヶ月目、PRO継続5・11・17ヶ月目
              </div>
            </div>
          </div>
        </div>
        ` : ''}

        <!-- Overall Statistics -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-chart-bar mr-2 text-purple-600"></i>全体統計
          </h3>
          <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div class="bg-blue-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">延長対象数</div>
              <div class="text-2xl font-bold text-blue-600">${stats.targetCount}人</div>
            </div>
            <div class="bg-green-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">延長確度記入済み</div>
              <div class="text-2xl font-bold text-green-600">${stats.certaintyFilledCount}人</div>
            </div>
            <div class="bg-purple-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">延長数</div>
              <div class="text-2xl font-bold text-purple-600">${stats.extensionCount}人</div>
            </div>
            <div class="bg-red-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">退会数（永久会員は別集計）</div>
              <div class="text-2xl font-bold text-red-600">${stats.withdrawalCount}人</div>
              <div class="text-xs text-gray-500">永久会員: ${stats.lifetimeCount ?? 0}人</div>
            </div>
            <div class="bg-indigo-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">延長率</div>
              <div class="text-2xl font-bold text-indigo-600">${stats.extensionRate}%</div>
            </div>
            <div class="bg-pink-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">延長率（対 結果お伝え）</div>
              <div class="text-2xl font-bold text-pink-600">${stats.extensionRateVsResult}%</div>
            </div>
            <div class="bg-yellow-50 rounded-lg p-4">
              <div class="text-sm text-gray-600 mb-1">残弾数</div>
              <div class="text-2xl font-bold text-yellow-600">${stats.remainingCount}人</div>
            </div>
          </div>
        </div>

        <!-- Extension Review Statistics -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          <!-- 1st Review (5 months) -->
          <div class="bg-white rounded-lg shadow-md p-6">
            <h3 class="text-xl font-bold text-gray-800 mb-4">
              <i class="fas fa-1 mr-2 text-blue-600"></i>1回目延長審査（5ヶ月目）
            </h3>
            <div class="space-y-3">
              <div class="flex justify-between items-center">
                <span class="text-gray-600">対象数</span>
                <span class="text-xl font-bold text-gray-800">${stats.exam1st.targetCount}人</span>
              </div>
              <div class="flex justify-between items-center">
                <span class="text-gray-600">延長数</span>
                <span class="text-xl font-bold text-green-600">${stats.exam1st.extensionCount}人</span>
              </div>
              <div class="flex justify-between items-center">
                <span class="text-gray-600">延長率</span>
                <span class="text-xl font-bold text-blue-600">${stats.exam1st.extensionRate}%</span>
              </div>
            </div>
          </div>

          <!-- 2nd Review (11 months) -->
          <div class="bg-white rounded-lg shadow-md p-6">
            <h3 class="text-xl font-bold text-gray-800 mb-4">
              <i class="fas fa-2 mr-2 text-purple-600"></i>2回目延長審査（11ヶ月目）
            </h3>
            <div class="space-y-3">
              <div class="flex justify-between items-center">
                <span class="text-gray-600">対象数</span>
                <span class="text-xl font-bold text-gray-800">${stats.exam2nd.targetCount}人</span>
              </div>
              <div class="flex justify-between items-center">
                <span class="text-gray-600">延長数</span>
                <span class="text-xl font-bold text-green-600">${stats.exam2nd.extensionCount}人</span>
              </div>
              <div class="flex justify-between items-center">
                <span class="text-gray-600">延長率</span>
                <span class="text-xl font-bold text-purple-600">${stats.exam2nd.extensionRate}%</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Team Statistics -->
        <div class="grid grid-cols-1 md:grid-cols-2 gap-6">
          ${[3, 4, 5, 6].map(round => {
            const key = ['exam3rd', 'exam4th', 'exam5th', 'exam6th'][round - 3];
            const review = stats[key] || { targetCount: 0, extensionCount: 0, extensionRate: 0, lifetimeCount: 0 };
            const label = round === 3 ? '通算17ヶ月目' : `PRO継続${5 + (round - 4) * 6}ヶ月目`;
            return `<div class="bg-white rounded-lg shadow-md p-6">
              <h3 class="text-xl font-bold text-gray-800 mb-4">${round}回目延長審査（${label}）</h3>
              <div class="space-y-3">
                <div class="flex justify-between"><span>対象数</span><span>${review.targetCount}人</span></div>
                <div class="flex justify-between"><span>延長数</span><span>${review.extensionCount}人</span></div>
                <div class="flex justify-between"><span>永久会員数</span><span>${review.lifetimeCount}人</span></div>
                <div class="flex justify-between"><span>延長率</span><span>${review.extensionRate}%</span></div>
              </div>
            </div>`;
          }).join('')}
        </div>
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-users-cog mr-2 text-purple-600"></i>チーム別延長率
          </h3>
          <div class="overflow-x-auto">
            <table class="w-full">
              <thead class="bg-gray-100">
                <tr>
                  <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">チーム名</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">延長対象数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">延長数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">退会数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">永久会員数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">延長率</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">1回目延長率</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">2回目延長率</th>
                  ${[3, 4, 5, 6].map(round => `<th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">${round}回目延長率</th>`).join('')}
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200">
                ${teamList.map(team => `
                  <tr class="hover:bg-gray-50">
                    <td class="px-4 py-3 text-sm font-medium text-gray-800">${team.teamName}</td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">${team.targetCount}人</td>
                    <td class="px-4 py-3 text-center text-sm text-green-600 font-semibold">${team.extensionCount}人</td>
                    <td class="px-4 py-3 text-center text-sm text-red-600">${team.withdrawalCount}人</td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">${team.lifetimeCount ?? 0}人</td>
                    <td class="px-4 py-3 text-center text-sm">
                      <span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-semibold ${
                        team.extensionRate >= 80 ? 'bg-green-100 text-green-800' :
                        team.extensionRate >= 60 ? 'bg-yellow-100 text-yellow-800' :
                        'bg-red-100 text-red-800'
                      }">
                        ${team.extensionRate}%
                      </span>
                    </td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">
                      ${team.exam1stExtensionRate}% <span class="text-xs text-gray-400">(${team.exam1stExtensionCount}/${team.exam1stTargetCount})</span>
                    </td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">
                      ${team.exam2ndExtensionRate}% <span class="text-xs text-gray-400">(${team.exam2ndExtensionCount}/${team.exam2ndTargetCount})</span>
                    </td>
                    ${['exam3rd', 'exam4th', 'exam5th', 'exam6th'].map(key => `<td class="px-4 py-3 text-center text-sm text-gray-600">${team[`${key}ExtensionRate`] ?? 0}% <span class="text-xs text-gray-400">(${team[`${key}ExtensionCount`] ?? 0}/${team[`${key}TargetCount`] ?? 0})</span></td>`).join('')}
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <!-- Tutor List -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-users mr-2 text-indigo-600"></i>Tutor別ヒアリング・審査対象
          </h3>
          <div class="overflow-x-auto">
            <table class="w-full">
              <thead class="bg-gray-100">
                <tr>
                  <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">Tutor名</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">ヒアリング対象数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">ヒアリング未完了</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">延長審査対象数</th>
                  <th class="px-4 py-3 text-center text-sm font-semibold text-gray-700">審査未完了</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200">
                ${tutorList.map(tutor => `
                  <tr class="hover:bg-gray-50">
                    <td class="px-4 py-3 text-sm font-medium text-gray-800">${tutor.tutorName}</td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">${tutor.hearingTargetCount}人</td>
                    <td class="px-4 py-3 text-center text-sm ${tutor.hearingIncompleteCount > 0 ? 'text-red-600 font-semibold' : 'text-gray-600'}">${tutor.hearingIncompleteCount}人</td>
                    <td class="px-4 py-3 text-center text-sm text-gray-600">${tutor.examTargetCount}人</td>
                    <td class="px-4 py-3 text-center text-sm ${tutor.examIncompleteCount > 0 ? 'text-red-600 font-semibold' : 'text-gray-600'}">${tutor.examIncompleteCount}人</td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;

  } catch (error) {
    console.error('Error loading extensions page:', error);
    
    // Determine error message based on error response
    let errorTitle = 'エラーが発生しました';
    let errorMessage = error.message || '不明なエラー';
    let errorDetail = '';
    
    if (error.response) {
      if (error.response.status === 503) {
        errorTitle = '延長審査DBが設定されていません';
        errorMessage = error.response.data?.error || 'データベースが設定されていません';
        errorDetail = 'Render.comの環境変数でEXTENSION_DATABASE_URLを設定してください';
      } else {
        errorMessage = error.response.data?.error || `サーバーエラー (${error.response.status})`;
        errorDetail = '延長審査DBの接続を確認してください';
      }
    }
    
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
        <i class="fas fa-exclamation-triangle text-4xl text-red-600 mb-4"></i>
        <h3 class="text-xl font-bold text-red-800 mb-2">${errorTitle}</h3>
        <p class="text-red-600 mb-2">${errorMessage}</p>
        ${errorDetail ? `<p class="text-sm text-red-500 mt-2">${errorDetail}</p>` : ''}
      </div>
    `;
  }
  
  // Update badges after rendering
  updateExtensionBadges();
}

/**
 * Render Suspensions Page
 */
async function renderSuspensionsPage() {
  const content = document.getElementById('content');
  
  // Show loading spinner
  content.innerHTML = `
    <div class="flex justify-center items-center min-h-screen">
      <div class="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600"></div>
    </div>
  `;
  
  try {
    // Fetch suspension data
    const response = await axios.get('/api/suspensions');
    const suspensions = response.data.data || [];
    const isCacheError = response.data.cache_error === true;
    
    // Render page
    content.innerHTML = `
      <div class="max-w-7xl mx-auto">
        ${isCacheError ? `
        <div class="bg-yellow-50 border border-yellow-300 rounded-lg px-4 py-3 mb-4 flex items-center gap-2">
          <i class="fas fa-exclamation-triangle text-yellow-500"></i>
          <span class="text-yellow-800 text-sm">Google Sheets に一時的に接続できないため、データを取得できませんでした。しばらく待ってから再読み込みしてください。</span>
          <button data-suspension-action="reload" class="ml-auto px-3 py-1 bg-yellow-200 hover:bg-yellow-300 text-yellow-800 text-xs rounded">再読み込み</button>
        </div>
        ` : ''}
        <div class="bg-white rounded-lg shadow-md p-6 mb-6">
          <div class="flex justify-between items-center mb-6">
            <h2 class="text-2xl font-bold text-gray-800">
              <i class="fas fa-pause-circle mr-2 text-blue-600"></i>休会管理
            </h2>
            <div class="text-sm text-gray-600">
              <i class="fas fa-users mr-2"></i>休会中: <span class="font-bold text-lg">${suspensions.length}</span>名
            </div>
          </div>
          
          <!-- Suspensions Table -->
          <div class="overflow-x-auto">
            <table class="min-w-full bg-white border border-gray-200">
              <thead class="bg-gray-50">
                <tr>
                  <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider border-b">生徒名</th>
                  <th class="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider border-b">学籍番号</th>
                  <th class="px-6 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider border-b">休会期間</th>
                  <th class="px-6 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider border-b">休会開始日</th>
                  <th class="px-6 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider border-b">休会終了予定</th>
                </tr>
              </thead>
              <tbody class="divide-y divide-gray-200">
                ${suspensions.length === 0 ? `
                  <tr>
                    <td colspan="5" class="px-6 py-8 text-center text-gray-500">
                      <i class="fas fa-info-circle mr-2"></i>休会中の生徒はいません
                    </td>
                  </tr>
                ` : suspensions.map(s => `
                  <tr class="hover:bg-gray-50 transition">
                    <td class="px-6 py-4 whitespace-nowrap">
                      <div class="font-medium text-gray-900">${studentDisplayText(s.studentName)}</div>
                    </td>
                    <td class="px-6 py-4 whitespace-nowrap">
                      <div class="text-sm text-gray-600">${studentDisplayText(s.studentId)}</div>
                    </td>
                    <td class="px-6 py-4 whitespace-nowrap text-center">
                      <span class="inline-flex items-center px-3 py-1 rounded-full text-sm font-semibold bg-orange-100 text-orange-800">
                        <i class="fas fa-calendar mr-1"></i>${studentDisplayText(s.suspensionMonths)}ヶ月
                      </span>
                    </td>
                    <td class="px-6 py-4 whitespace-nowrap text-center text-sm text-gray-600">
                      ${studentDisplayText(s.suspensionStartDate || '-')}
                    </td>
                    <td class="px-6 py-4 whitespace-nowrap text-center">
                      <span class="text-sm font-medium text-blue-600">
                        ${studentDisplayText(s.suspensionEndDate || '-')}
                      </span>
                    </td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  } catch (error) {
    console.error('Error loading suspensions page:', error);
    content.innerHTML = `
      <div class="max-w-4xl mx-auto">
        <div class="bg-red-50 border border-red-200 rounded-lg p-6">
          <h3 class="text-lg font-semibold text-red-800 mb-2">
            <i class="fas fa-exclamation-triangle mr-2"></i>エラーが発生しました
          </h3>
          <p class="text-red-600">休会データの読み込みに失敗しました。</p>
          <p class="text-sm text-red-500 mt-2">Google Sheetsの接続を確認してください。</p>
        </div>
      </div>
    `;
  }
}

/**
 * Render Database Management Page
 */
async function renderDatabasePage() {
  const content = document.getElementById('content');
  
  // Show loading
  content.innerHTML = `
    <div class="text-center py-12">
      <i class="fas fa-spinner fa-spin text-4xl text-blue-600"></i>
      <p class="mt-4 text-gray-600">データベース情報を読み込んでいます...</p>
    </div>
  `;

  try {
    // Fetch database stats
    const statsRes = await axios.get(`${API_BASE}/api/database/stats`);
    const connectionRes = await axios.get(`${API_BASE}/api/database/connection-info`);
    
    if (!statsRes.data.success || !connectionRes.data.success) {
      throw new Error('データの取得に失敗しました');
    }

    const stats = statsRes.data.data;
    const connections = connectionRes.data.data;

    content.innerHTML = `
      <div class="space-y-6">
        <!-- Page Title -->
        <div class="bg-gradient-to-r from-indigo-600 to-purple-600 text-white rounded-lg shadow-lg p-6">
          <div class="flex justify-between items-start">
            <div>
              <h2 class="text-3xl font-bold">
                <i class="fas fa-database mr-3"></i>データベース管理
              </h2>
              <p class="mt-2 text-indigo-100">データベースの使用状況とパフォーマンスを確認します</p>
            </div>
            <button onclick="runDatabaseMigration()" 
                    class="px-4 py-2 bg-white text-indigo-600 font-semibold rounded-lg hover:bg-indigo-50 transition">
              <i class="fas fa-sync-alt mr-2"></i>マイグレーション実行
            </button>
          </div>
        </div>

        <!-- Main Database Stats -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-server mr-2 text-indigo-600"></i>メインデータベース
          </h3>
          
          ${stats.mainDatabase.error ? `
            <div class="bg-red-50 border border-red-200 rounded-lg p-4 text-red-800">
              <i class="fas fa-exclamation-triangle mr-2"></i>${stats.mainDatabase.error}
            </div>
          ` : `
            <!-- Overview Cards -->
            <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
              <div class="bg-gradient-to-br from-blue-50 to-blue-100 rounded-lg p-4">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm text-gray-600 mb-1">データベース容量</div>
                    <div class="text-2xl font-bold text-blue-600">${stats.mainDatabase.totalSize}</div>
                  </div>
                  <i class="fas fa-hdd text-4xl text-blue-400"></i>
                </div>
              </div>
              
              <div class="bg-gradient-to-br from-green-50 to-green-100 rounded-lg p-4">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm text-gray-600 mb-1">総レコード数</div>
                    <div class="text-2xl font-bold text-green-600">${stats.mainDatabase.totalRows?.toLocaleString() || 0}</div>
                  </div>
                  <i class="fas fa-list text-4xl text-green-400"></i>
                </div>
              </div>
              
              <div class="bg-gradient-to-br from-purple-50 to-purple-100 rounded-lg p-4">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm text-gray-600 mb-1">接続数</div>
                    <div class="text-2xl font-bold text-purple-600">${connections.mainDatabase.totalConnections}</div>
                    <div class="text-xs text-gray-500 mt-1">アイドル: ${connections.mainDatabase.idleConnections}</div>
                  </div>
                  <i class="fas fa-plug text-4xl text-purple-400"></i>
                </div>
              </div>
            </div>

            <!-- Table Sizes -->
            <div class="mb-6">
              <h4 class="text-lg font-semibold text-gray-700 mb-3">
                <i class="fas fa-table mr-2"></i>テーブル別容量
              </h4>
              <div class="overflow-x-auto">
                <table class="w-full">
                  <thead class="bg-gray-100">
                    <tr>
                      <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">テーブル名</th>
                      <th class="px-4 py-3 text-right text-sm font-semibold text-gray-700">容量</th>
                      <th class="px-4 py-3 text-right text-sm font-semibold text-gray-700">割合</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-200">
                    ${stats.mainDatabase.tables.map(table => {
                      const percentage = ((table.size_bytes / stats.mainDatabase.totalSizeBytes) * 100).toFixed(1);
                      return `
                        <tr class="hover:bg-gray-50">
                          <td class="px-4 py-3 text-sm font-medium text-gray-800">${table.tablename}</td>
                          <td class="px-4 py-3 text-sm text-right text-gray-600">${table.size}</td>
                          <td class="px-4 py-3 text-sm text-right">
                            <div class="flex items-center justify-end">
                              <div class="w-24 h-2 bg-gray-200 rounded-full mr-2">
                                <div class="h-2 bg-blue-500 rounded-full" style="width: ${percentage}%"></div>
                              </div>
                              <span class="text-gray-600">${percentage}%</span>
                            </div>
                          </td>
                        </tr>
                      `;
                    }).join('')}
                  </tbody>
                </table>
              </div>
            </div>

            <!-- Row Counts -->
            <div>
              <h4 class="text-lg font-semibold text-gray-700 mb-3">
                <i class="fas fa-list-ol mr-2"></i>テーブル別レコード数
              </h4>
              <div class="grid grid-cols-2 md:grid-cols-4 gap-4">
                ${stats.mainDatabase.rowCounts.map(row => `
                  <div class="bg-gray-50 rounded-lg p-3">
                    <div class="text-xs text-gray-600 mb-1">${row.table_name}</div>
                    <div class="text-xl font-bold text-gray-800">${parseInt(row.row_count).toLocaleString()}</div>
                  </div>
                `).join('')}
              </div>
            </div>
          `}
        </div>

        <!-- Extension Database Stats -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-server mr-2 text-purple-600"></i>延長管理データベース
          </h3>
          
          ${stats.extensionDatabase.error ? `
            <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-4 text-yellow-800">
              <i class="fas fa-info-circle mr-2"></i>${stats.extensionDatabase.error}
            </div>
          ` : `
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-6">
              <div class="bg-gradient-to-br from-purple-50 to-purple-100 rounded-lg p-4">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm text-gray-600 mb-1">データベース容量</div>
                    <div class="text-2xl font-bold text-purple-600">${stats.extensionDatabase.totalSize}</div>
                  </div>
                  <i class="fas fa-hdd text-4xl text-purple-400"></i>
                </div>
              </div>
              
              <div class="bg-gradient-to-br from-pink-50 to-pink-100 rounded-lg p-4">
                <div class="flex items-center justify-between">
                  <div>
                    <div class="text-sm text-gray-600 mb-1">総レコード数</div>
                    <div class="text-2xl font-bold text-pink-600">${stats.extensionDatabase.totalRows?.toLocaleString() || 0}</div>
                  </div>
                  <i class="fas fa-list text-4xl text-pink-400"></i>
                </div>
              </div>
            </div>

            ${stats.extensionDatabase.tables && stats.extensionDatabase.tables.length > 0 ? `
              <div class="overflow-x-auto">
                <table class="w-full">
                  <thead class="bg-gray-100">
                    <tr>
                      <th class="px-4 py-3 text-left text-sm font-semibold text-gray-700">テーブル名</th>
                      <th class="px-4 py-3 text-right text-sm font-semibold text-gray-700">容量</th>
                    </tr>
                  </thead>
                  <tbody class="divide-y divide-gray-200">
                    ${stats.extensionDatabase.tables.map(table => `
                      <tr class="hover:bg-gray-50">
                        <td class="px-4 py-3 text-sm font-medium text-gray-800">${table.tablename}</td>
                        <td class="px-4 py-3 text-sm text-right text-gray-600">${table.size}</td>
                      </tr>
                    `).join('')}
                  </tbody>
                </table>
              </div>
            ` : ''}
          `}
        </div>

        <!-- Performance Tips -->
        <div class="bg-gradient-to-r from-yellow-50 to-orange-50 border border-yellow-200 rounded-lg p-6">
          <h3 class="text-lg font-bold text-gray-800 mb-3">
            <i class="fas fa-lightbulb mr-2 text-yellow-600"></i>パフォーマンス改善のヒント
          </h3>
          <ul class="space-y-2 text-sm text-gray-700">
            <li class="flex items-start">
              <i class="fas fa-check-circle text-green-600 mr-2 mt-1"></i>
              <span>定期的に不要なデータを削除して容量を削減しましょう</span>
            </li>
            <li class="flex items-start">
              <i class="fas fa-check-circle text-green-600 mr-2 mt-1"></i>
              <span>インデックスが適切に設定されているか確認しましょう</span>
            </li>
            <li class="flex items-start">
              <i class="fas fa-check-circle text-green-600 mr-2 mt-1"></i>
              <span>接続プールの設定を最適化しましょう（現在: ${connections.mainDatabase.totalConnections}接続）</span>
            </li>
            <li class="flex items-start">
              <i class="fas fa-check-circle text-green-600 mr-2 mt-1"></i>
              <span>大量データ取得時はページネーションを活用しましょう</span>
            </li>
          </ul>
        </div>
      </div>
    `;

  } catch (error) {
    console.error('Error loading database page:', error);
    
    content.innerHTML = `
      <div class="bg-red-50 border border-red-200 rounded-lg p-6 text-center">
        <i class="fas fa-exclamation-triangle text-4xl text-red-600 mb-4"></i>
        <h3 class="text-xl font-bold text-red-800 mb-2">エラーが発生しました</h3>
        <p class="text-red-600 mb-2">${error.message}</p>
        <p class="text-sm text-red-500 mt-2">データベース情報の取得に失敗しました。</p>
      </div>
    `;
  }
}


// ===========================================
// Broadcast Helper Functions
// ===========================================

/**
 * Show modal dialog
 */
function showModal(content) {
  const modalHtml = `
    <div id="broadcast-modal" class="fixed inset-0 bg-gray-600 bg-opacity-50 overflow-y-auto h-full w-full z-50 flex items-center justify-center" onclick="if(event.target.id === 'broadcast-modal') closeModal()">
      <div class="relative bg-white rounded-lg shadow-xl max-w-2xl w-full m-4 p-6" onclick="event.stopPropagation()">
        ${content}
      </div>
    </div>
  `;
  
  // Remove existing modal if any
  const existingModal = document.getElementById('broadcast-modal');
  if (existingModal) {
    if (typeof clearBroadcastImagesWithin === 'function') clearBroadcastImagesWithin(existingModal);
    existingModal.remove();
  }
  
  document.body.insertAdjacentHTML('beforeend', modalHtml);
}

/**
 * Close modal dialog
 */
function closeModal() {
  const modal = document.getElementById('broadcast-modal');
  if (modal) {
    if (typeof clearBroadcastImagesWithin === 'function') clearBroadcastImagesWithin(modal);
    modal.remove();
  }
}

/**
 * Show notification toast
 */
function showNotification(message, type = 'info') {
  const colors = {
    success: 'bg-green-600',
    error: 'bg-red-600',
    warning: 'bg-yellow-600',
    info: 'bg-blue-600'
  };
  
  const icons = {
    success: 'fa-check-circle',
    error: 'fa-exclamation-circle',
    warning: 'fa-exclamation-triangle',
    info: 'fa-info-circle'
  };
  
  const notificationHtml = `
    <div id="broadcast-notification" class="${colors[type]} text-white px-6 py-3 rounded-lg shadow-lg fixed top-4 right-4 z-50 flex items-center gap-3 animate-fade-in">
      <i class="fas ${icons[type]}"></i>
      <span>${message}</span>
    </div>
  `;
  
  // Remove existing notification if any
  const existingNotification = document.getElementById('broadcast-notification');
  if (existingNotification) {
    existingNotification.remove();
  }
  
  document.body.insertAdjacentHTML('beforeend', notificationHtml);
  
  // Auto remove after 3 seconds
  setTimeout(() => {
    const notification = document.getElementById('broadcast-notification');
    if (notification) {
      notification.style.opacity = '0';
      notification.style.transition = 'opacity 0.3s ease-out';
      setTimeout(() => notification.remove(), 300);
    }
  }, 3000);
}

// Run database migration
async function runDatabaseMigration() {
  if (!confirm('データベースマイグレーションを実行しますか？\n\nこの操作により、不足しているテーブルやカラムが作成されます。')) {
    return;
  }
  
  try {
    console.log('🔄 Starting migration...');
    showNotification('マイグレーションを実行中...', 'info');
    
    const response = await axios.post(`${API_BASE}/api/database/migrate`, {}, {
      headers: {
        'Authorization': `Bearer ${sessionToken}`
      }
    });
    
    console.log('Migration response:', response.data);
    
    if (response.data.success) {
      const lessonReportsExists = response.data.lessonReportsTableExists;
      console.log(`lesson_reports table exists: ${lessonReportsExists}`);
      
      showNotification(
        `✅ マイグレーションが完了しました\nlesson_reportsテーブル: ${lessonReportsExists ? '作成済み' : '未作成'}`,
        'success'
      );
      
      // Check all tables
      const tablesResponse = await axios.get(`${API_BASE}/api/database/tables`);
      console.log('All tables:', tablesResponse.data.tables);
      
      // Reload the database page
      setTimeout(() => {
        renderDatabasePage();
      }, 1000);
    } else {
      throw new Error(response.data.error);
    }
  } catch (error) {
    console.error('Migration error:', error);
    console.error('Error response:', error.response?.data);
    showNotification(
      '❌ マイグレーション実行エラー: ' + (error.response?.data?.error || error.message),
      'error'
    );
  }
}

// ===========================================
// Broadcast Functions
// ===========================================

// Broadcast state
let broadcastTutors = [];
let broadcastTemplates = [];
let broadcastLogs = [];
let broadcastIsSending = false;   // 送信中フラグ（タブ切り替えで維持）
let broadcastCurrentJobId = null; // ポーリング中のジョブID
let broadcastPollingTimer = null; // ポーリングタイマー

/**
 * 送信中オーバーレイを表示（body直下に挿入 → タブ切り替えでも残る）
 * @param {number} sent  - 送信済み件数
 * @param {number} total - 合計件数
 * @param {number} failed - 送信失敗件数
 * @param {number} unknown - 送達不明件数
 */
function showBroadcastSendingOverlay(sent = 0, total = 0, failed = 0, unknown = 0) {
  const existing = document.getElementById('broadcast-sending-overlay');
  const processed = sent + failed + unknown;
  const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
  const progressText = total > 0
    ? `${processed} / ${total} 件処理済み（成功 ${sent}・失敗 ${failed}${unknown > 0 ? `・送達不明 ${unknown}` : ''}）`
    : '準備中...';
  const progressHtml = `
    <div class="w-full bg-gray-200 rounded-full h-3 mt-2">
      <div id="broadcast-progress-bar"
           class="bg-blue-500 h-3 rounded-full transition-all duration-500"
           style="width: ${pct}%"></div>
    </div>
    <p id="broadcast-progress-text" class="text-sm text-gray-600 mt-2">
      ${progressText}
    </p>
  `;
  if (existing) {
    // すでに表示中なら進捗部分だけ更新
    const bar = document.getElementById('broadcast-progress-bar');
    const txt = document.getElementById('broadcast-progress-text');
    if (bar) bar.style.width = pct + '%';
    if (txt) txt.textContent = progressText;
    return;
  }
  const overlay = document.createElement('div');
  overlay.id = 'broadcast-sending-overlay';
  overlay.className = 'fixed inset-0 bg-black bg-opacity-60 z-50 flex items-center justify-center';
  overlay.innerHTML = `
    <div class="bg-white rounded-2xl shadow-2xl p-10 flex flex-col items-center gap-4 max-w-sm w-full mx-4">
      <div class="relative">
        <div class="w-20 h-20 rounded-full border-4 border-blue-100 flex items-center justify-center">
          <i class="fas fa-paper-plane text-blue-600 text-3xl animate-bounce"></i>
        </div>
        <div class="absolute inset-0 rounded-full border-4 border-blue-500 border-t-transparent animate-spin"></div>
      </div>
      <div class="text-center w-full">
        <p class="text-xl font-bold text-gray-800 mb-1">送信中...</p>
        <p class="text-xs text-gray-400 mb-3">別のタブに移動しても送信は継続されます</p>
        ${progressHtml}
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
}

/**
 * 送信中オーバーレイを非表示
 */
function hideBroadcastSendingOverlay() {
  const overlay = document.getElementById('broadcast-sending-overlay');
  if (overlay) overlay.remove();
}

/**
 * 送信完了ポップアップを表示
 */
function showBroadcastCompleteModal(result, isTest) {
  const sent = result.sent ?? 1;
  const total = result.total ?? 1;
  const failed = result.failed ?? 0;
  const unknown = result.unknown ?? 0;
  const hasErrors = failed > 0;
  const needsReview = unknown > 0;

  const successHtml = isTest
    ? `<p class="text-lg text-gray-700">テスト送信が完了しました。</p>`
    : `
      <div class="flex justify-center gap-8 my-2">
        <div class="text-center">
          <p class="text-3xl font-bold text-green-600">${sent}</p>
          <p class="text-sm text-gray-500">送信成功</p>
        </div>
        ${hasErrors ? `
        <div class="text-center">
          <p class="text-3xl font-bold text-red-500">${failed}</p>
          <p class="text-sm text-gray-500">送信失敗</p>
        </div>` : ''}
        ${needsReview ? `
        <div class="text-center">
          <p class="text-3xl font-bold text-yellow-600">${unknown}</p>
          <p class="text-sm text-gray-500">送達不明</p>
        </div>` : ''}
        <div class="text-center">
          <p class="text-3xl font-bold text-gray-700">${total}</p>
          <p class="text-sm text-gray-500">合計</p>
        </div>
      </div>
      ${(hasErrors || needsReview) ? `<p class="text-xs text-gray-500 mt-1">失敗分は再開できます。送達不明は重複防止のため自動再送しません。</p>` : ''}
    `;

  showModal(`
    <div class="text-center">
      <div class="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center mx-auto mb-4">
        <i class="fas fa-check-circle text-green-600 text-4xl"></i>
      </div>
      <h2 class="text-2xl font-bold text-gray-800 mb-3">${needsReview ? '送信処理完了（要確認）' : '送信完了'}</h2>
      ${successHtml}
      <button onclick="closeModal()" class="mt-6 w-full bg-green-600 text-white px-6 py-3 rounded-lg hover:bg-green-700 transition font-semibold">
        閉じる
      </button>
    </div>
  `);
}

/**
 * Render Broadcast Page
 */
async function renderBroadcastPage() {
  // タブ切り替えで戻ってきたとき、送信中ならオーバーレイを再表示してポーリングを再接続
  if (broadcastIsSending && broadcastCurrentJobId) {
    showBroadcastSendingOverlay(0, 0);
    if (!broadcastPollingTimer) {
      _startBroadcastPolling(broadcastCurrentJobId, 0, false);
    }
  }

  document.getElementById('content').innerHTML = `
    <div class="min-h-screen bg-gradient-to-br from-blue-50 to-indigo-50 p-8">
      <div class="max-w-7xl mx-auto">
        <div class="flex justify-between items-center mb-8">
          <div>
            <h1 class="text-4xl font-bold text-blue-900 mb-2">
              <i class="fas fa-bullhorn mr-3 text-blue-600"></i>一斉送信
            </h1>
            <p class="text-gray-600">Discord一斉送信メッセージ管理</p>
          </div>
          <button data-broadcast-template-action="open" class="bg-indigo-600 text-white px-6 py-3 rounded-lg hover:bg-indigo-700 transition">
            <i class="fas fa-folder-open mr-2"></i>テンプレート管理
          </button>
        </div>

        <div id="broadcast-recovery-container" class="hidden mb-6"></div>
        
        <!-- Broadcast Form -->
        <div class="bg-white rounded-xl shadow-md p-6 mb-6">
          <h2 class="text-xl font-bold text-gray-800 mb-4">
            <i class="fas fa-paper-plane mr-2 text-blue-600"></i>メッセージ送信
          </h2>
          
          <!-- Target Settings -->
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-2">
                <i class="fas fa-users mr-1"></i>送信対象
              </label>
              <select id="broadcast-target-status" onchange="updateBroadcastTargetInfo(); updatePreviewCount();" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
                <option value="アクティブ">アクティブ生徒のみ</option>
                <option value="レッスン中">レッスン中（永久会員・在籍プラン除く）</option>
                <option value="永久会員">永久会員（アクティブ且つ契約状況：永久会員）</option>
                <option value="エントリープラン">エントリープラン（アクティブ or レッスン準備中 且つ契約プラン：エントリープラン）</option>
                <option value="レッスン準備中">レッスン準備中</option>
                <option value="休会">休会中</option>
              </select>
              <!-- 送信対象の条件バッジ -->
              <div id="broadcast-target-info" class="mt-2"></div>
            </div>
            
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-2">
                <i class="fas fa-chalkboard-teacher mr-1"></i>担当Tutor
              </label>
              <select id="broadcast-target-tutor" onchange="updatePreviewCount()" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
                <option value="all">全てのTutor</option>
              </select>
            </div>
          </div>
          
          <div class="mb-4">
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              <i class="fas fa-hashtag mr-1"></i>送信先チャンネル
            </label>
            <select id="broadcast-channel-type" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent">
              <option value="notice">お知らせ</option>
              <option value="tips">お役立ち情報</option>
              <option value="anken">案件・追加サポート</option>
              <option value="chat">チャット</option>
            </select>
          </div>
          
          <div class="mb-4">
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              <i class="fas fa-comment-alt mr-1"></i>メッセージ内容
            </label>
            <textarea id="broadcast-content" rows="6" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent" placeholder="送信するメッセージを入力してください..."></textarea>
          </div>
          
          <div class="mb-4">
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              <i class="fas fa-image mr-1"></i>添付画像（任意）
            </label>
            
            <!-- Image Upload Section -->
            <div class="border-2 border-dashed border-gray-300 rounded-lg p-4 bg-gray-50">
              <!-- File Input -->
              <input type="file" id="broadcast-image-file" accept="image/jpeg,image/jpg,image/png,image/gif,image/webp" class="hidden" onchange="handleImageUpload(event)">
              
              <!-- Upload Button -->
              <button type="button" onclick="document.getElementById('broadcast-image-file').click()" class="bg-blue-600 text-white px-4 py-2 rounded-lg hover:bg-blue-700 transition mb-2">
                <i class="fas fa-upload mr-2"></i>画像をアップロード
              </button>
              
              <p class="text-xs text-gray-500 mb-2">対応形式: JPEG, PNG, GIF, WebP（最大8MB）</p>
              
              <!-- Image Preview -->
              <div id="broadcast-image-preview" class="hidden mt-3">
                <img id="broadcast-image-preview-img" src="" alt="Preview" class="max-w-full max-h-48 rounded border border-gray-300">
                <button type="button" onclick="removeImagePreview()" class="mt-2 text-red-600 hover:text-red-800 text-sm">
                  <i class="fas fa-times mr-1"></i>画像を削除
                </button>
              </div>
              
              <!-- Upload Status -->
              <div id="broadcast-image-upload-status" class="hidden mt-2"></div>
              
              <!-- Hidden field for image URL -->
              <input type="hidden" id="broadcast-image-url">
            </div>
            
            <!-- Discord Markdown Help -->
            <div class="mt-3 bg-blue-50 border border-blue-200 rounded-lg p-3">
              <p class="text-sm font-semibold text-blue-900 mb-2">
                <i class="fas fa-info-circle mr-1"></i>Discord マークダウン対応
              </p>
              <div class="text-xs text-gray-700 space-y-1">
                <p><code class="bg-white px-1 rounded">**太字**</code> → <strong>太字</strong></p>
                <p><code class="bg-white px-1 rounded">*斜体*</code> → <em>斜体</em></p>
                <p><code class="bg-white px-1 rounded">__下線__</code> → <u>下線</u></p>
                <p><code class="bg-white px-1 rounded">~~取り消し線~~</code> → <del>取り消し線</del></p>
                <p><code class="bg-white px-1 rounded"># 見出し1</code> → 大きな見出し</p>
                <p><code class="bg-white px-1 rounded">## 見出し2</code> → 中くらいの見出し</p>
                <p><code class="bg-white px-1 rounded">### 見出し3</code> → 小さな見出し</p>
              </div>
            </div>
          </div>
          
          <!-- Preview Section -->
          <div class="bg-blue-50 border border-blue-200 rounded-lg p-4 mb-4">
            <h3 class="text-sm font-bold text-blue-900 mb-2">
              <i class="fas fa-eye mr-2"></i>送信先プレビュー
            </h3>
            <p id="preview-count" class="text-gray-700">
              <i class="fas fa-spinner fa-spin mr-2"></i>読み込み中...
            </p>
          </div>
          
          <!-- Action Buttons -->
          <div class="flex gap-3">
            <button onclick="previewBroadcast()" class="flex-1 bg-blue-600 text-white px-6 py-3 rounded-lg hover:bg-blue-700 transition font-semibold">
              <i class="fas fa-eye mr-2"></i>送信先を確認
            </button>
            <button onclick="sendBroadcast()" class="flex-1 bg-green-600 text-white px-6 py-3 rounded-lg hover:bg-green-700 transition font-semibold">
              <i class="fas fa-paper-plane mr-2"></i>送信
            </button>
            <button data-broadcast-template-write="save" class="bg-indigo-600 text-white px-6 py-3 rounded-lg hover:bg-indigo-700 transition font-semibold">
              <i class="fas fa-save mr-2"></i>テンプレート保存
            </button>
          </div>
        </div>
        
        <!-- Schedule Management Section -->
        <div class="bg-white rounded-xl shadow-md p-6 mb-6">
          <div class="flex justify-between items-center mb-4">
            <h2 class="text-xl font-bold text-gray-800">
              <i class="fas fa-clock mr-2 text-purple-600"></i>定期送信スケジュール
            </h2>
            <button onclick="showScheduleModal()" class="bg-purple-600 text-white px-4 py-2 rounded-lg hover:bg-purple-700 transition">
              <i class="fas fa-plus mr-2"></i>新規スケジュール
            </button>
          </div>
          <div id="schedule-list-container">
            <p class="text-gray-500 text-center py-8">
              <i class="fas fa-spinner fa-spin mr-2"></i>スケジュールを読み込み中...
            </p>
          </div>
        </div>
        
        <!-- Logs Section -->
        <div class="bg-white rounded-xl shadow-md p-6">
          <div class="flex justify-between items-center mb-4">
            <h2 class="text-xl font-bold text-gray-800">
              <i class="fas fa-history mr-2 text-blue-600"></i>送信履歴
            </h2>
            <button onclick="loadBroadcastLogs()" class="bg-gray-600 text-white px-4 py-2 rounded-lg hover:bg-gray-700 transition">
              <i class="fas fa-sync-alt mr-2"></i>更新
            </button>
          </div>
          <div id="broadcast-logs-container">
            <p class="text-gray-500 text-center py-8">
              <i class="fas fa-inbox mr-2"></i>送信履歴を読み込み中...
            </p>
          </div>
        </div>
      </div>
    </div>
  `;
  
  // Load tutors and initial preview
  await loadBroadcastTutors();
  updateBroadcastTargetInfo();   // 初期表示時にもバッジを描画
  await updatePreviewCount();
  await loadSchedules();
  await loadBroadcastLogs();
  await restoreRecoverableBroadcastJob();
}

/**
 * Load tutors for filtering
 */
async function loadBroadcastTutors() {
  try {
    const response = await axios.get(`${API_BASE}/api/broadcast/tutors`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (response.data.success) {
      broadcastTutors = response.data.tutors;
      
      const selectElement = document.getElementById('broadcast-target-tutor');
      if (selectElement) {
        // Add test option first
        const testOption = document.createElement('option');
        testOption.value = 'test';
        testOption.textContent = '🧪 テスト送信';
        testOption.style.backgroundColor = '#FEF3C7';
        testOption.style.fontWeight = 'bold';
        selectElement.appendChild(testOption);
        
        // Add separator
        const separator = document.createElement('option');
        separator.disabled = true;
        separator.textContent = '──────────────';
        selectElement.appendChild(separator);
        
        // Add tutor options
        broadcastTutors.forEach(tutor => {
          const option = document.createElement('option');
          option.value = tutor.notion_name;
          option.textContent = tutor.notion_name;
          selectElement.appendChild(option);
        });
        
        // If crew role, disable "all" option
        if (currentUser.role === 'crew') {
          selectElement.querySelector('option[value="all"]').disabled = true;
          selectElement.selectedIndex = 3; // Select first tutor (after test and separator)
        }
      }
    }
  } catch (error) {
    console.error('Error loading tutors:', error);
    showNotification('Tutor一覧の取得に失敗しました', 'error');
  }
}

/**
 * 送信対象ドロップダウン変更時にステータス・契約プランのバッジを表示する
 */
function updateBroadcastTargetInfo() {
  const el = document.getElementById('broadcast-target-info');
  if (!el) return;

  const val = document.getElementById('broadcast-target-status')?.value || 'アクティブ';

  // 各オプションの条件定義
  const infoMap = {
    'アクティブ': {
      rows: [
        { label: 'ステータス',   badges: [{ text: 'アクティブ', color: 'green' }] },
        { label: '契約プラン', badges: [{ text: '（指定なし・全プラン対象）', color: 'gray' }] },
      ],
      note: null,
    },
    'レッスン中': {
      rows: [
        { label: 'ステータス',   badges: [{ text: 'アクティブ', color: 'green' }] },
        { label: '契約プラン', badges: [
          { text: '永久会員', color: 'red', exclude: true },
          { text: '在籍プラン', color: 'red', exclude: true },
        ]},
      ],
      note: '※ 永久会員・在籍プランを除いた通常レッスン中の生徒',
    },
    '永久会員': {
      rows: [
        { label: 'ステータス',   badges: [{ text: 'アクティブ', color: 'green' }] },
        { label: '契約プラン', badges: [{ text: '永久会員', color: 'purple' }] },
      ],
      note: '※ アクティブ かつ 契約プランが永久会員の生徒のみ',
    },
    'レッスン準備中': {
      rows: [
        { label: 'ステータス',   badges: [{ text: 'レッスン準備中', color: 'blue' }] },
        { label: '契約プラン', badges: [{ text: '（指定なし・全プラン対象）', color: 'gray' }] },
      ],
      note: null,
    },
    '休会': {
      rows: [
        { label: 'ステータス',   badges: [{ text: '休会', color: 'orange' }] },
        { label: '契約プラン', badges: [{ text: '（指定なし・全プラン対象）', color: 'gray' }] },
      ],
      note: null,
    },
    'エントリープラン': {
      rows: [
        { label: 'ステータス', badges: [
          { text: 'アクティブ', color: 'green' },
          { text: 'レッスン準備中', color: 'blue' },
        ]},
        { label: '契約プラン', badges: [{ text: 'エントリープラン', color: 'yellow' }] },
      ],
      note: '※ アクティブまたはレッスン準備中 かつ 契約プランがエントリープランの生徒',
    },
  };

  const colorClass = {
    green:  'bg-green-100 text-green-800 border border-green-300',
    blue:   'bg-blue-100 text-blue-800 border border-blue-300',
    purple: 'bg-purple-100 text-purple-800 border border-purple-300',
    orange: 'bg-orange-100 text-orange-800 border border-orange-300',
    gray:   'bg-gray-100 text-gray-600 border border-gray-200',
    yellow: 'bg-yellow-100 text-yellow-800 border border-yellow-300',
    red:    'bg-red-100 text-red-700 border border-red-300 line-through',
  };

  const info = infoMap[val];
  if (!info) { el.innerHTML = ''; return; }

  const rowsHtml = info.rows.map(row => `
    <div class="flex items-center gap-2 flex-wrap">
      <span class="text-xs text-gray-500 w-20 shrink-0">${row.label}:</span>
      <div class="flex items-center gap-1 flex-wrap">
        ${row.badges.map(b => {
          const excludePrefix = b.exclude ? '<span class="text-red-500 font-bold mr-0.5">✕</span>' : '';
          return `<span class="inline-flex items-center text-xs font-semibold px-2 py-0.5 rounded-full ${colorClass[b.color] || colorClass.gray}">${excludePrefix}${b.text}</span>`;
        }).join('')}
      </div>
    </div>
  `).join('');

  const noteHtml = info.note
    ? `<p class="text-xs text-gray-400 mt-1"><i class="fas fa-info-circle mr-1"></i>${info.note}</p>`
    : '';

  el.innerHTML = `
    <div class="bg-gray-50 border border-gray-200 rounded-lg px-3 py-2 space-y-1">
      ${rowsHtml}
      ${noteHtml}
    </div>
  `;
}

/**
 * Update preview count
 */
async function updatePreviewCount() {
  const targetStatus = document.getElementById('broadcast-target-status')?.value || 'アクティブ';
  const targetTutor = document.getElementById('broadcast-target-tutor')?.value || 'all';
  const previewElement = document.getElementById('preview-count');
  
  if (!previewElement) return;
  
  // Handle test mode
  if (targetTutor === 'test') {
    previewElement.innerHTML = `
      <i class="fas fa-flask mr-2 text-yellow-600"></i>
      <span class="font-bold text-xl text-yellow-900">テスト送信モード</span>
      <span class="text-sm text-gray-600 ml-2">（テスト用Webhookに送信されます）</span>
    `;
    return;
  }
  
  previewElement.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>読み込み中...';
  
  try {
    const response = await axios.post(`${API_BASE}/api/broadcast/preview`, {
      targetStatus,
      targetTutor: targetTutor === 'all' ? null : targetTutor
    }, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (response.data.success) {
      const count = response.data.count;
      previewElement.innerHTML = `
        <i class="fas fa-check-circle mr-2 text-green-600"></i>
        <span class="font-bold text-2xl text-blue-900">${count}</span>名の生徒に送信されます
      `;
    }
  } catch (error) {
    console.error('Error getting preview:', error);
    previewElement.innerHTML = '<i class="fas fa-exclamation-triangle mr-2 text-red-600"></i>プレビューの取得に失敗しました';
  }
}

/**
 * Preview broadcast targets
 */
async function previewBroadcast() {
  const targetStatus = document.getElementById('broadcast-target-status').value;
  const targetTutor = document.getElementById('broadcast-target-tutor').value;
  
  // Handle test mode
  if (targetTutor === 'test') {
    showModal(`
      <h2 class="text-2xl font-bold mb-4">
        <i class="fas fa-flask mr-2 text-yellow-600"></i>テスト送信プレビュー
      </h2>
      <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-4 mb-4">
        <p class="text-yellow-800 font-semibold mb-2">
          <i class="fas fa-info-circle mr-2"></i>テストモード
        </p>
        <p class="text-sm text-gray-700 mb-2">
          以下のテスト用Webhookに送信されます：
        </p>
        <div class="bg-white rounded p-3 text-xs font-mono break-all text-gray-600">
          https://discord.com/api/webhooks/1282616705817903146/M4KSU...
        </div>
        <p class="text-sm text-gray-700 mt-2">
          <i class="fas fa-user mr-1"></i>メンション: <code class="bg-white px-2 py-1 rounded">@766666980086120470</code>
        </p>
      </div>
      <div class="mt-4 flex gap-3">
        <button onclick="closeModal()" class="flex-1 bg-gray-500 text-white px-6 py-3 rounded-lg hover:bg-gray-600 transition">
          閉じる
        </button>
        <button onclick="closeModal(); sendBroadcast(true);" class="flex-1 bg-yellow-600 text-white px-6 py-3 rounded-lg hover:bg-yellow-700 transition">
          <i class="fas fa-flask mr-2"></i>テスト送信
        </button>
      </div>
    `);
    return;
  }
  
  try {
    const response = await axios.post(`${API_BASE}/api/broadcast/preview`, {
      targetStatus,
      targetTutor: targetTutor === 'all' ? null : targetTutor
    }, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (response.data.success) {
      const students = response.data.students;
      
      // Show modal with student list
      const studentListHtml = students.map(s => `
        <div class="flex items-center justify-between py-2 px-3 hover:bg-gray-50 rounded">
          <div>
            <span class="font-semibold">${studentDisplayText(s.name)}</span>
            <span class="text-gray-500 text-sm ml-2">(${studentDisplayText(s.student_id)})</span>
          </div>
          <div class="text-sm text-gray-600">
            <i class="fas fa-chalkboard-teacher mr-1"></i>${studentDisplayText(s.homeroom_tutor)}
          </div>
        </div>
      `).join('');
      
      showModal(`
        <h2 class="text-2xl font-bold mb-4">
          <i class="fas fa-users mr-2 text-blue-600"></i>送信先プレビュー
        </h2>
        <p class="text-gray-700 mb-4">
          以下の<span class="font-bold text-blue-900 text-xl">${students.length}名</span>の生徒に送信されます：
        </p>
        <div class="max-h-96 overflow-y-auto border border-gray-200 rounded-lg p-2">
          ${studentListHtml}
        </div>
        <div class="mt-4 flex gap-3">
          <button onclick="closeModal()" class="flex-1 bg-gray-500 text-white px-6 py-3 rounded-lg hover:bg-gray-600 transition">
            閉じる
          </button>
          <button onclick="closeModal(); sendBroadcast(true);" class="flex-1 bg-green-600 text-white px-6 py-3 rounded-lg hover:bg-green-700 transition">
            <i class="fas fa-paper-plane mr-2"></i>この内容で送信
          </button>
        </div>
      `);
    }
  } catch (error) {
    console.error('Error previewing broadcast:', error);
    showNotification('プレビューの取得に失敗しました', 'error');
  }
}

/**
 * Send broadcast message（ジョブ登録 → ポーリングで進捗監視）
 * @param {boolean} confirmed - 確認済みかどうか（プレビューモーダルから呼び出す場合 true）
 */
async function sendBroadcast(confirmed = false) {
  // 二重送信防止：最初にチェック（confirm より前）
  if (broadcastIsSending) {
    showNotification('送信中です。完了までお待ちください', 'warning');
    return;
  }

  const content     = document.getElementById('broadcast-content').value.trim();
  const imageId     = document.getElementById('broadcast-image-url').value.trim();
  const channelType = document.getElementById('broadcast-channel-type').value;
  const targetStatus = document.getElementById('broadcast-target-status').value;
  const targetTutor  = document.getElementById('broadcast-target-tutor').value;

  if (!content) {
    showNotification('メッセージ内容を入力してください', 'error');
    return;
  }

  // 未確認の場合は確認モーダルを表示して中断
  if (!confirmed) {
    const isTest = targetTutor === 'test';
    const targetLabel = document.getElementById('broadcast-target-status').options[
      document.getElementById('broadcast-target-status').selectedIndex
    ].text;
    const channelLabel = document.getElementById('broadcast-channel-type').options[
      document.getElementById('broadcast-channel-type').selectedIndex
    ].text;
    showModal(`
      <div class="text-center">
        <div class="w-16 h-16 bg-yellow-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <i class="fas fa-paper-plane text-yellow-600 text-3xl"></i>
        </div>
        <h2 class="text-2xl font-bold text-gray-800 mb-3">送信確認</h2>
        <div class="bg-gray-50 rounded-lg p-4 text-left mb-4 space-y-2 text-sm">
          <p><span class="text-gray-500">送信対象：</span><span class="font-semibold">${targetLabel}</span></p>
          <p><span class="text-gray-500">チャンネル：</span><span class="font-semibold">${channelLabel}</span></p>
          ${isTest ? '<p class="text-yellow-600 font-semibold"><i class="fas fa-flask mr-1"></i>テスト送信モード</p>' : ''}
        </div>
        <p class="text-sm text-gray-500 mb-6">この操作は取り消せません。</p>
        <div class="flex gap-3">
          <button onclick="closeModal()" class="flex-1 bg-gray-500 text-white px-6 py-3 rounded-lg hover:bg-gray-600 transition">キャンセル</button>
          <button onclick="closeModal(); sendBroadcast(true);" class="flex-1 ${isTest ? 'bg-yellow-500 hover:bg-yellow-600' : 'bg-green-600 hover:bg-green-700'} text-white px-6 py-3 rounded-lg transition font-semibold">
            <i class="fas fa-paper-plane mr-2"></i>${isTest ? 'テスト送信' : '送信する'}
          </button>
        </div>
      </div>
    `);
    return;
  }

  const isTest = targetTutor === 'test';

  try {
    broadcastIsSending = true;
    showBroadcastSendingOverlay(0, 0);

    const requestData = {
      content,
      imageId: imageId || null,
      channelType,
      targetStatus,
      targetTutor: (targetTutor === 'all' || targetTutor === 'test') ? null : targetTutor,
      name: isTest
        ? `Test Broadcast ${new Date().toLocaleString('ja-JP')}`
        : `Broadcast ${new Date().toLocaleString('ja-JP')}`,
      saveAsTemplate: false,
      isTest
    };

    // サーバーへジョブ登録（即座に jobId が返る）
    const response = await axios.post(`${API_BASE}/api/broadcast/send`, requestData, {
      headers: { 'Authorization': `Bearer ${sessionToken}` },
      timeout: 30000
    });

    if (!response.data.success) {
      throw new Error(response.data.error || '送信ジョブの登録に失敗しました');
    }

    // ポーリング開始
    broadcastCurrentJobId = response.data.jobId;
    _startBroadcastPolling(response.data.jobId, response.data.total, isTest);

  } catch (error) {
    console.error('Error starting broadcast:', error);
    hideBroadcastSendingOverlay();
    broadcastIsSending = false;
    broadcastCurrentJobId = null;
    showNotification('送信の開始に失敗しました: ' + (error.response?.data?.error || error.message), 'error');
  }
}

function renderBroadcastRecoveryBanner(job) {
  const container = document.getElementById('broadcast-recovery-container');
  if (!container) return;

  const retryable = Number(job.pending || 0) + Number(job.failed || 0);
  const unknownRecipients = Array.isArray(job.unknownRecipients) ? job.unknownRecipients : [];
  const unknownNames = unknownRecipients
    .map(recipient => escapeHtml(recipient.name || recipient.studentId))
    .join('、');
  const canResume = retryable > 0 && job.status !== 'running' && job.status !== 'pending';
  const canAcknowledge = retryable === 0 && Number(job.unknown || 0) > 0 && job.status === 'needs_review';
  const lastError = job.lastError ? escapeHtml(job.lastError) : '';

  container.className = 'mb-6 bg-yellow-50 border border-yellow-300 rounded-xl p-5';
  container.innerHTML = `
    <div class="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
      <div>
        <h2 class="font-bold text-yellow-900 mb-2">
          <i class="fas fa-exclamation-triangle mr-2"></i>中断または未完了の一斉送信があります
        </h2>
        <p class="text-sm text-yellow-900">
          成功 ${job.sent}件・未送信 ${job.pending}件・失敗 ${job.failed}件・送達不明 ${job.unknown}件
        </p>
        <p class="text-xs text-yellow-800 mt-1">
          再開時は成功済みと送達不明を除外し、未送信・失敗分だけを送信します。
        </p>
        ${unknownNames ? `<p class="text-xs text-yellow-800 mt-2">送達不明（自動再送しません）：${unknownNames}</p>` : ''}
        ${lastError ? `<p class="text-xs text-red-700 mt-2 break-words"><i class="fas fa-bug mr-1"></i>停止理由：${lastError}</p>` : ''}
      </div>
      ${canResume ? `
        <button onclick="resumeBroadcast('${job.jobId}')"
                class="shrink-0 bg-yellow-600 text-white px-5 py-3 rounded-lg hover:bg-yellow-700 transition font-semibold">
          <i class="fas fa-play mr-2"></i>未送信分だけ再開
        </button>
      ` : ''}
      ${canAcknowledge ? `
        <button onclick="acknowledgeBroadcast('${job.jobId}')"
                class="shrink-0 bg-gray-600 text-white px-5 py-3 rounded-lg hover:bg-gray-700 transition font-semibold">
          <i class="fas fa-check mr-2"></i>確認済みにする
        </button>
      ` : ''}
    </div>
  `;
}

async function restoreRecoverableBroadcastJob() {
  try {
    const container = document.getElementById('broadcast-recovery-container');
    if (container) {
      container.className = 'hidden mb-6';
      container.innerHTML = '';
    }
    const response = await axios.get(`${API_BASE}/api/broadcast/jobs/recoverable`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` },
      timeout: 30000
    });
    const job = response.data.job;
    if (!job) return;

    if (job.status === 'running' || job.status === 'pending') {
      broadcastIsSending = true;
      broadcastCurrentJobId = job.jobId;
      showBroadcastSendingOverlay(job.sent, job.total, job.failed, job.unknown);
      _startBroadcastPolling(job.jobId, job.total, job.isTest);
      return;
    }
    renderBroadcastRecoveryBanner(job);
  } catch (error) {
    console.warn('[Broadcast] Failed to restore previous job:', error.message);
    const container = document.getElementById('broadcast-recovery-container');
    if (container) {
      container.className = 'mb-6 bg-red-50 border border-red-300 rounded-xl p-5 text-sm text-red-800';
      container.textContent = '中断した一斉送信の復旧情報を取得できませんでした: ' +
        (error.response?.data?.error || error.message);
    }
  }
}

async function resumeBroadcast(jobId) {
  if (!confirm('成功済みと送達不明を除外し、未送信・失敗分だけ送信します。再開しますか？')) return;

  try {
    broadcastIsSending = true;
    broadcastCurrentJobId = jobId;
    showBroadcastSendingOverlay(0, 0);
    const response = await axios.post(
      `${API_BASE}/api/broadcast/jobs/${jobId}/resume`,
      {},
      {
        headers: { 'Authorization': `Bearer ${sessionToken}` },
        timeout: 30000
      }
    );
    const job = response.data.job;
    showBroadcastSendingOverlay(job.sent, job.total, job.failed, job.unknown);
    _startBroadcastPolling(jobId, job.total, job.isTest);
  } catch (error) {
    broadcastIsSending = false;
    broadcastCurrentJobId = null;
    hideBroadcastSendingOverlay();
    showNotification('送信の再開に失敗しました: ' + (error.response?.data?.error || error.message), 'error');
  }
}

async function acknowledgeBroadcast(jobId) {
  if (!confirm('送達不明者を確認済みとして、この通知を閉じますか？')) return;
  try {
    await axios.post(
      `${API_BASE}/api/broadcast/jobs/${jobId}/acknowledge`,
      {},
      {
        headers: { 'Authorization': `Bearer ${sessionToken}` },
        timeout: 30000
      }
    );
    await restoreRecoverableBroadcastJob();
    showNotification('送達不明の確認を記録しました', 'success');
  } catch (error) {
    showNotification('確認状態の更新に失敗しました: ' + (error.response?.data?.error || error.message), 'error');
  }
}

/**
 * ポーリングを開始して進捗を監視する
 */
function _startBroadcastPolling(jobId, total, isTest) {
  // 既存タイマーをクリア
  if (broadcastPollingTimer) clearTimeout(broadcastPollingTimer);

  const poll = async () => {
    try {
      const res = await axios.get(`${API_BASE}/api/broadcast/jobs/${jobId}`, {
        headers: { 'Authorization': `Bearer ${sessionToken}` },
        timeout: 10000
      });

      if (!res.data.success) throw new Error(res.data.error || '進捗を取得できませんでした');

      const job = res.data.job;

      // オーバーレイの進捗を更新
      showBroadcastSendingOverlay(job.sent, job.total, job.failed, job.unknown);

      const terminalStatuses = ['completed', 'failed', 'interrupted', 'needs_review'];
      if (terminalStatuses.includes(job.status)) {
        clearTimeout(broadcastPollingTimer);
        broadcastPollingTimer = null;
        broadcastIsSending = false;
        broadcastCurrentJobId = null;

        hideBroadcastSendingOverlay();
        if (job.status === 'completed' || job.status === 'needs_review') {
          showBroadcastCompleteModal(
            { sent: job.sent, total: job.total, failed: job.failed, unknown: job.unknown },
            job.isTest
          );
        } else {
          showNotification('一斉送信が中断されました。成功済みを除外して再開できます。', 'error');
        }

        // 送信履歴を更新
        if (currentPage === 'broadcast') {
          await loadBroadcastLogs();
          await restoreRecoverableBroadcastJob();
        }
        return;
      }
    } catch (err) {
      // ネットワークエラーなどは無視して次のポーリングを待つ
      console.warn('[Broadcast] Polling error (will retry):', err.message);
    }
    broadcastPollingTimer = setTimeout(poll, 2000);
  };

  broadcastPollingTimer = setTimeout(poll, 0);
}

/**
 * Save as template
 */
async function saveTemplate(button) {
  return runBroadcastTemplateSave(button);
}

/**
 * Show templates modal
 */
async function showTemplatesModal() {
  if (!currentUser || !['admin', 'leader', 'crew'].includes(currentUser.role) || !sessionToken) return;
  const templateToken = sessionToken;
  const templateRole = currentUser.role;
  const templateContent = document.getElementById('content');
  try {
    const response = await axios.get(`${API_BASE}/api/broadcast/templates`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (templateToken !== sessionToken || currentUser?.role !== templateRole || currentPage !== 'broadcast' || document.getElementById('content') !== templateContent) return;
    if (response.data.success) {
      broadcastTemplates = response.data.templates;
      
      const templatesHtml = broadcastTemplates.length === 0 ? `
        <p class="text-gray-500 text-center py-8">
          <i class="fas fa-inbox mr-2"></i>テンプレートがありません
        </p>
      ` : broadcastTemplates.map(t => `
        <div class="border border-gray-200 rounded-lg p-4 hover:bg-gray-50 transition">
          <div class="flex justify-between items-start mb-2">
            <h3 class="font-bold text-lg text-gray-800">${escapeHtml(t.name)}</h3>
            <div class="flex gap-2">
              <button onclick="loadTemplate(${t.id})" class="bg-blue-600 text-white px-3 py-1 rounded hover:bg-blue-700 transition text-sm">
                <i class="fas fa-download mr-1"></i>読込
              </button>
              <button data-broadcast-template-write="delete" data-broadcast-template-id="${escapeHtml(String(t.id)).replace(/"/g, '&quot;')}" class="bg-red-600 text-white px-3 py-1 rounded hover:bg-red-700 transition text-sm">
                <i class="fas fa-trash mr-1"></i>削除
              </button>
            </div>
          </div>
          <p class="text-gray-700 text-sm mb-2 whitespace-pre-wrap">${escapeHtml(t.content)}</p>
          <div class="flex gap-4 text-xs text-gray-500">
            <span><i class="fas fa-hashtag mr-1"></i>${escapeHtml(t.channel_type)}</span>
            ${t.target_tutor ? `<span><i class="fas fa-chalkboard-teacher mr-1"></i>${escapeHtml(t.target_tutor)}</span>` : ''}
            ${t.image_url ? '<span><i class="fas fa-image mr-1"></i>画像あり</span>' : ''}
          </div>
        </div>
      `).join('');
      
      showModal(`<div data-broadcast-template-view>
        <h2 class="text-2xl font-bold mb-4">
          <i class="fas fa-folder-open mr-2 text-indigo-600"></i>テンプレート管理
        </h2>
        <div class="max-h-96 overflow-y-auto space-y-3">
          ${templatesHtml}
        </div>
        <button data-broadcast-template-action="close" class="mt-4 w-full bg-gray-600 text-white px-6 py-3 rounded-lg hover:bg-gray-700 transition">
          閉じる
        </button></div>
      `);
    }
  } catch (error) {
    if (templateToken !== sessionToken || currentUser?.role !== templateRole || currentPage !== 'broadcast' || document.getElementById('content') !== templateContent) return;
    console.error('Error loading templates');
    showNotification('テンプレートの取得に失敗しました', 'error');
  }
}

/**
 * Load template into form
 */
function loadTemplate(templateId) {
  const template = broadcastTemplates.find(t => t.id === templateId);
  if (!template) return;
  
  document.getElementById('broadcast-content').value = template.content;
  document.getElementById('broadcast-channel-type').value = template.channel_type;
  
  // Load image if exists
  if (template.image_url) {
    const imageId = template.image_url;
    document.getElementById('broadcast-image-url').value = imageId;
    
    // Show image preview from server
    const previewImg = document.getElementById('broadcast-image-preview-img');
    loadBroadcastAuthenticatedImage(previewImg, imageId, document.getElementById('broadcast-image-preview'));
    
    // Show upload status message
    const statusElement = document.getElementById('broadcast-image-upload-status');
    statusElement.className = 'mt-2 text-green-600';
    statusElement.innerHTML = '<i class="fas fa-check-circle mr-2"></i>画像を読み込みました';
    statusElement.classList.remove('hidden');
  } else {
    // Clear image
    clearBroadcastAuthenticatedImage(document.getElementById('broadcast-image-preview-img'), document.getElementById('broadcast-image-preview'));
    document.getElementById('broadcast-image-url').value = '';
    document.getElementById('broadcast-image-preview').classList.add('hidden');
    document.getElementById('broadcast-image-upload-status').classList.add('hidden');
  }
  
  if (template.target_tutor) {
    document.getElementById('broadcast-target-tutor').value = template.target_tutor;
  }
  
  closeModal();
  updatePreviewCount();
  showNotification('✅ テンプレートを読み込みました', 'success');
}

/**
 * Delete template
 */
async function deleteTemplate(templateId, button) {
  return runBroadcastTemplateDelete(templateId, button);
}

/**
 * Load broadcast logs
 */
async function loadBroadcastLogs() {
  try {
    const response = await axios.get(`${API_BASE}/api/broadcast/logs?limit=50`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (response.data.success) {
      broadcastLogs = response.data.logs;
      renderBroadcastLogs();
    }
  } catch (error) {
    console.error('Error loading logs');
    const container = document.getElementById('broadcast-logs-container');
    if (container) {
      container.innerHTML = `
        <p class="text-red-600 text-center py-8">
          <i class="fas fa-exclamation-triangle mr-2"></i>送信履歴の取得に失敗しました
        </p>
      `;
    }
  }
}

/**
 * Render broadcast logs
 */
function renderBroadcastLogs() {
  const container = document.getElementById('broadcast-logs-container');
  if (!container) return;
  
  if (broadcastLogs.length === 0) {
    container.innerHTML = `
      <p class="text-gray-500 text-center py-8">
        <i class="fas fa-inbox mr-2"></i>送信履歴がありません
      </p>
    `;
    return;
  }
  
  // Group logs by broadcast_message_id
  const groupedLogs = {};
  broadcastLogs.forEach(log => {
    if (!groupedLogs[log.broadcast_message_id]) {
      groupedLogs[log.broadcast_message_id] = [];
    }
    groupedLogs[log.broadcast_message_id].push(log);
  });
  
  const logsHtml = Object.entries(groupedLogs).map(([broadcastId, logs]) => {
    const firstLog = logs[0];
    const successCount = logs.filter(l => l.status === 'sent').length;
    const failCount = logs.filter(l => l.status === 'failed').length;
    const unknownCount = logs.filter(l => l.status === 'unknown').length;
    const totalCount = logs.length;
    
    return `
      <div class="border border-gray-200 rounded-lg p-4 hover:bg-gray-50 transition">
        <div class="flex justify-between items-start mb-2">
          <div>
            <h3 class="font-bold text-gray-800">${escapeHtml(firstLog.message_name || 'Broadcast ' + broadcastId)}</h3>
            <p class="text-sm text-gray-600">
              <i class="fas fa-clock mr-1"></i>${new Date(firstLog.sent_at).toLocaleString('ja-JP')}
            </p>
          </div>
          <div class="flex gap-2 items-center">
            <span class="bg-green-100 text-green-800 px-3 py-1 rounded-full text-sm font-semibold">
              <i class="fas fa-check mr-1"></i>${successCount}
            </span>
            ${failCount > 0 ? `
              <span class="bg-red-100 text-red-800 px-3 py-1 rounded-full text-sm font-semibold">
                <i class="fas fa-times mr-1"></i>${failCount}
              </span>
            ` : ''}
            ${unknownCount > 0 ? `
              <span class="bg-yellow-100 text-yellow-800 px-3 py-1 rounded-full text-sm font-semibold">
                <i class="fas fa-question mr-1"></i>${unknownCount}
              </span>
            ` : ''}
          </div>
        </div>
        <div class="flex gap-2 text-xs text-gray-500">
          <span><i class="fas fa-hashtag mr-1"></i>${escapeHtml(firstLog.channel_type)}</span>
          <span><i class="fas fa-users mr-1"></i>${totalCount}名</span>
        </div>
      </div>
    `;
  }).join('');
  
  container.innerHTML = logsHtml;
}

/**
 * Handle image upload
 */
async function handleImageUpload(event) {
  return uploadBroadcastPreviewImage(event, 'broadcast');
}

/**
 * Remove image preview
 */
function removeImagePreview() {
  clearBroadcastAuthenticatedImage(document.getElementById('broadcast-image-preview-img'), document.getElementById('broadcast-image-preview'));
  document.getElementById('broadcast-image-url').value = '';
  document.getElementById('broadcast-image-file').value = '';
  document.getElementById('broadcast-image-preview').classList.add('hidden');
  document.getElementById('broadcast-image-upload-status').classList.add('hidden');
  showNotification('画像を削除しました', 'info');
}

// ===========================================
// Schedule Functions
// ===========================================

/**
 * Load all schedules
 */
async function loadSchedules() {
  try {
    const response = await axios.get(`${API_BASE}/api/broadcast/schedules`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    
    if (response.data.success) {
      broadcastSchedules = response.data.schedules;
      renderScheduleList(broadcastSchedules);
    }
  } catch (error) {
    console.error('Error loading schedules');
    document.getElementById('schedule-list-container').innerHTML = `
      <p class="text-red-600 text-center py-8">
        <i class="fas fa-exclamation-triangle mr-2"></i>スケジュールの取得に失敗しました
      </p>
      <p class="text-xs text-gray-600 text-center">
        時間をおいて再度お試しください
      </p>
    `;
  }
}

/**
 * Render schedule list
 */
function renderScheduleList(schedules) {
  const container = document.getElementById('schedule-list-container');
  
  if (schedules.length === 0) {
    container.innerHTML = `
      <p class="text-gray-500 text-center py-8">
        <i class="fas fa-inbox mr-2"></i>スケジュールがありません
      </p>
    `;
    return;
  }
  
  const schedulesHtml = schedules.map(schedule => {
    const enabled = schedule.schedule_enabled;
    const statusBadge = enabled 
      ? '<span class="bg-green-100 text-green-800 px-2 py-1 rounded text-xs font-semibold">有効</span>'
      : '<span class="bg-gray-100 text-gray-800 px-2 py-1 rounded text-xs font-semibold">無効</span>';
    
    // Parse cron expression
    const cronParts = schedule.schedule_cron.split(' ');
    const minute = cronParts[0];
    const hour = cronParts[1];
    const dayOfWeek = cronParts[4];
    
    const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
    const dayName = dayNames[parseInt(dayOfWeek)] || '毎日';
    const timeStr = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
    
    let frequencyStr = '毎週';
    if (cronParts[2] === '1-7') {
      frequencyStr = '毎月第1';
    } else if (schedule.schedule_cron.includes('biweekly')) {
      frequencyStr = '2週間ごとの';
    }
    
    const scheduleStr = `${frequencyStr}${dayName}曜日 ${timeStr}`;
    
    const lastSent = schedule.last_sent_at 
      ? new Date(schedule.last_sent_at).toLocaleString('ja-JP')
      : '未送信';
    
    return `
      <div class="border border-gray-200 rounded-lg p-4 hover:shadow-md transition">
        <div class="flex justify-between items-start mb-2">
          <div class="flex-1">
            <div class="flex items-center gap-2 mb-1">
              <h3 class="text-lg font-semibold text-gray-800">${escapeHtml(schedule.name)}</h3>
              ${statusBadge}
            </div>
            <p class="text-sm text-purple-600 mb-1">
              <i class="fas fa-clock mr-1"></i>${escapeHtml(scheduleStr)}
            </p>
            <p class="text-xs text-gray-600 mb-2">
              <i class="fas fa-hashtag mr-1"></i>${escapeHtml(schedule.channel_type)} |
              <i class="fas fa-users mr-1"></i>${escapeHtml(schedule.target_status)} |
              <i class="fas fa-chalkboard-teacher mr-1"></i>${escapeHtml(schedule.target_tutor || '全て')}
              ${schedule.image_url ? ' | <i class="fas fa-image text-purple-600 mr-1"></i>画像あり' : ''}
            </p>
            <p class="text-sm text-gray-700 line-clamp-2">${escapeHtml(schedule.content)}</p>
            <p class="text-xs text-gray-500 mt-2">
              最終送信: ${lastSent}
            </p>
          </div>
          <div class="flex flex-col gap-2 ml-4">
            <button data-broadcast-schedule-action="toggle" data-broadcast-schedule-id="${schedule.id}" class="px-3 py-1 rounded ${enabled ? 'bg-gray-500 hover:bg-gray-600' : 'bg-green-500 hover:bg-green-600'} text-white text-xs transition">
              <i class="fas fa-${enabled ? 'pause' : 'play'} mr-1"></i>${enabled ? '無効化' : '有効化'}
            </button>
            <button onclick="editSchedule(${schedule.id})" class="px-3 py-1 rounded bg-blue-500 hover:bg-blue-600 text-white text-xs transition">
              <i class="fas fa-edit mr-1"></i>編集
            </button>
            <button data-broadcast-schedule-action="delete" data-broadcast-schedule-id="${schedule.id}" class="px-3 py-1 rounded bg-red-500 hover:bg-red-600 text-white text-xs transition">
              <i class="fas fa-trash mr-1"></i>削除
            </button>
          </div>
        </div>
      </div>
    `;
  }).join('');
  
  container.innerHTML = `<div class="space-y-3">${schedulesHtml}</div>`;
}

/**
 * Show schedule modal
 */
/**
 * Show schedule modal
 */
function showScheduleModal(scheduleId = null) {
  if (!sessionToken || !currentUser || !['admin', 'leader', 'crew'].includes(currentUser.role) || currentPage !== 'broadcast') return;
  if (scheduleId != null && (!Number.isSafeInteger(scheduleId) || scheduleId <= 0 || !broadcastSchedules.some(row => Number(row.id) === scheduleId))) return;
  const schedule = scheduleId ? broadcastSchedules.find(s => s.id === scheduleId) : null;
  
  // Helper function to generate 30-minute interval time options
  const generateTimeOptions = () => {
    let options = '';
    for (let hour = 0; hour < 24; hour++) {
      for (let minute of [0, 30]) {
        const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
        const selected = schedule && schedule.schedule_time === timeStr ? 'selected' : 
                        (!schedule && timeStr === '17:00' ? 'selected' : '');
        options += `<option value="${timeStr}" ${selected}>${timeStr}</option>`;
      }
    }
    return options;
  };
  
  const modalContent = `
    <div id="broadcast-schedule-editor" class="max-w-2xl mx-auto">
      <h2 class="text-2xl font-bold mb-6">
        <i class="fas fa-clock mr-2 text-purple-600"></i>${schedule ? 'スケジュール編集' : '新規スケジュール作成'}
      </h2>
      
      <div class="space-y-4">
        <!-- Name -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-tag mr-1"></i>スケジュール名
          </label>
          <input type="text" id="schedule-name" value="${escapeHtml(schedule ? schedule.name : '').replace(/"/g, '&quot;')}" placeholder="例: 毎週金曜日のお知らせ" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
        </div>
        
        <!-- Frequency -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-repeat mr-1"></i>頻度
          </label>
          <select id="schedule-frequency" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            <option value="weekly">毎週</option>
            <option value="biweekly">2週間ごと</option>
            <option value="monthly">毎月第1</option>
          </select>
        </div>
        
        <!-- Day of Week -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-calendar-day mr-1"></i>曜日
          </label>
          <select id="schedule-day" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            <option value="0">日曜日</option>
            <option value="1">月曜日</option>
            <option value="2">火曜日</option>
            <option value="3">水曜日</option>
            <option value="4">木曜日</option>
            <option value="5" selected>金曜日</option>
            <option value="6">土曜日</option>
          </select>
        </div>
        
        <!-- Time -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-clock mr-1"></i>時刻（30分単位）
          </label>
          <select id="schedule-time" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            ${generateTimeOptions()}
          </select>
          <p class="text-xs text-gray-500 mt-1">
            <i class="fas fa-info-circle mr-1"></i>スケジュールチェックは30分ごとに実行されます
          </p>
        </div>
        
        <!-- Target Status -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-users mr-1"></i>送信対象
          </label>
          <select id="schedule-target-status" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            <option value="アクティブ">アクティブ生徒のみ</option>
            <option value="レッスン中">レッスン中（永久会員・在籍プラン除く）</option>
            <option value="永久会員">永久会員（アクティブ且つ契約状況：永久会員）</option>
            <option value="レッスン準備中">レッスン準備中</option>
            <option value="休会">休会中</option>
          </select>
        </div>
        
        <!-- Target Tutor -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-chalkboard-teacher mr-1"></i>担当Tutor
          </label>
          <select id="schedule-target-tutor" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            <option value="">全てのTutor</option>
          </select>
        </div>
        
        <!-- Channel Type -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-hashtag mr-1"></i>送信先チャンネル
          </label>
          <select id="schedule-channel-type" class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">
            <option value="notice">お知らせ</option>
            <option value="tips">お役立ち情報</option>
            <option value="anken">案件・追加サポート</option>
            <option value="chat">チャット</option>
          </select>
        </div>
        
        <!-- Content -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-comment-alt mr-1"></i>メッセージ内容
          </label>
          <textarea id="schedule-content" rows="4" placeholder="送信するメッセージを入力してください..." class="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500">${escapeHtml(schedule ? schedule.content : '')}</textarea>
        </div>
        
        <!-- Image Upload for Schedule -->
        <div>
          <label class="block text-sm font-semibold text-gray-700 mb-2">
            <i class="fas fa-image mr-1"></i>添付画像（任意）
          </label>
          <div class="border-2 border-dashed border-gray-300 rounded-lg p-4 bg-gray-50">
            <input type="file" id="schedule-image-file" accept="image/jpeg,image/jpg,image/png,image/gif,image/webp" class="hidden" onchange="handleScheduleImageUpload(event)">
            <button type="button" onclick="document.getElementById('schedule-image-file').click()" class="bg-purple-600 text-white px-4 py-2 rounded-lg hover:bg-purple-700 transition mb-2">
              <i class="fas fa-upload mr-2"></i>画像をアップロード
            </button>
            <p class="text-xs text-gray-500 mb-2">対応形式: JPEG, PNG, GIF, WebP（最大8MB）</p>
            <div id="schedule-image-preview" class="hidden mt-3">
              <img id="schedule-image-preview-img" src="" alt="Preview" class="max-w-full max-h-48 rounded border border-gray-300">
              <button type="button" onclick="removeScheduleImagePreview()" class="mt-2 text-red-600 hover:text-red-800 text-sm">
                <i class="fas fa-times mr-1"></i>画像を削除
              </button>
            </div>
            <div id="schedule-image-upload-status" class="hidden mt-2"></div>
            <input type="hidden" id="schedule-image-id">
          </div>
        </div>
        
        <!-- Enabled -->
        <div class="flex items-center">
          <input type="checkbox" id="schedule-enabled" ${schedule ? (schedule.schedule_enabled ? 'checked' : '') : 'checked'} class="mr-2 w-4 h-4 text-purple-600 focus:ring-purple-500">
          <label for="schedule-enabled" class="text-sm font-semibold text-gray-700">
            スケジュールを有効にする
          </label>
        </div>
      </div>
      
      <div class="mt-6 flex gap-3">
        <button onclick="closeModal()" class="flex-1 bg-gray-500 text-white px-6 py-3 rounded-lg hover:bg-gray-600 transition">
          <i class="fas fa-times mr-2"></i>キャンセル
        </button>
        <button data-broadcast-schedule-save class="flex-1 bg-purple-600 text-white px-6 py-3 rounded-lg hover:bg-purple-700 transition">
          <i class="fas fa-save mr-2"></i>保存
        </button>
      </div>
    </div>
  `;
  
  showModal(modalContent);
  registerBroadcastScheduleEditor(scheduleId);
  
  // Load tutors for selector
  if (broadcastTutors && broadcastTutors.length > 0) {
    const tutorSelect = document.getElementById('schedule-target-tutor');
    broadcastTutors.forEach(tutor => {
      const option = document.createElement('option');
      option.value = tutor.notion_name;
      option.textContent = tutor.notion_name;
      tutorSelect.appendChild(option);
    });
  }
  
  // Set values if editing
  if (schedule) {
    // Parse cron to set form values
    const cronParts = schedule.schedule_cron.split(' ');
    document.getElementById('schedule-time').value = `${cronParts[1].padStart(2, '0')}:${cronParts[0].padStart(2, '0')}`;
    document.getElementById('schedule-day').value = cronParts[4];
    document.getElementById('schedule-target-status').value = schedule.target_status;
    document.getElementById('schedule-target-tutor').value = schedule.target_tutor || '';
    document.getElementById('schedule-channel-type').value = schedule.channel_type;
    
    // Set image if exists
    if (schedule.image_url) {
      const imageId = schedule.image_url;
      document.getElementById('schedule-image-id').value = imageId;
      
      // Show image preview from server
      const previewImg = document.getElementById('schedule-image-preview-img');
    loadBroadcastAuthenticatedImage(previewImg, imageId, document.getElementById('schedule-image-preview'));
      
      const statusElement = document.getElementById('schedule-image-upload-status');
      statusElement.className = 'mt-2 text-green-600';
      statusElement.innerHTML = '<i class="fas fa-check-circle mr-2"></i>画像を読み込みました';
      statusElement.classList.remove('hidden');
    }
    
    // Determine frequency
    if (cronParts[2] === '1-7') {
      document.getElementById('schedule-frequency').value = 'monthly';
    } else if (schedule.schedule_cron.includes('biweekly')) {
      document.getElementById('schedule-frequency').value = 'biweekly';
    } else {
      document.getElementById('schedule-frequency').value = 'weekly';
    }
  }
}

/**
 * Save schedule
 */
async function saveSchedule(scheduleId = null) {
  const state = beginBroadcastScheduleSave(scheduleId);
  if (!state) return;
  try {
  const name = document.getElementById('schedule-name').value.trim();
  const frequency = document.getElementById('schedule-frequency').value;
  const dayOfWeek = document.getElementById('schedule-day').value;
  const time = document.getElementById('schedule-time').value;
  const targetStatus = document.getElementById('schedule-target-status').value;
  const targetTutor = document.getElementById('schedule-target-tutor').value;
  const channelType = document.getElementById('schedule-channel-type').value;
  const content = document.getElementById('schedule-content').value.trim();
  const enabled = document.getElementById('schedule-enabled').checked;
  const imageId = document.getElementById('schedule-image-id').value.trim();
  
  if (!name || !content) {
    showNotification('スケジュール名とメッセージ内容は必須です', 'error');
    return;
  }
  
  // Validate time format (30-minute intervals)
  if (!['weekly', 'biweekly', 'monthly'].includes(frequency) || !/^[0-6]$/.test(dayOfWeek) || !/^(?:[01]\d|2[0-3]):(?:00|30)$/.test(time)) {
    showNotification('頻度・曜日・時刻を確認してください', 'error');
    return;
  }
  const [hour, minute] = time.split(':');
  if (minute !== '00' && minute !== '30') {
    showNotification('時刻は30分単位で設定してください（00分または30分）', 'error');
    return;
  }
  
  // Generate cron expression
  let cronExpression;
  
  switch (frequency) {
    case 'weekly':
      cronExpression = `${minute} ${hour} * * ${dayOfWeek}`;
      break;
    case 'biweekly':
      // Add 'biweekly' marker as a comment in the cron expression
      cronExpression = `${minute} ${hour} * * ${dayOfWeek} biweekly`;
      break;
    case 'monthly':
      cronExpression = `${minute} ${hour} 1-7 * ${dayOfWeek}`;
      break;
    default:
      cronExpression = `${minute} ${hour} * * ${dayOfWeek}`;
  }

    const response = await axios.post(`${API_BASE}/api/broadcast/schedules`, {
      id: scheduleId,
      name,
      content,
      imageId: imageId || null,
      channelType,
      targetStatus,
      targetTutor: targetTutor || null,
      scheduleCron: cronExpression,
      scheduleEnabled: enabled
    }, {
      headers: { 'Authorization': `Bearer ${state.token}` }
    });
    
    if (!broadcastScheduleContextCurrent(state)) return;
    if (!response.data.success) throw new Error('Schedule save failed');
    if (response.data.success) {
      showNotification(`✅ スケジュールを${scheduleId ? '更新' : '作成'}しました`, 'success');
      closeModal();
      await loadSchedules();
    }
  } catch (error) {
    if (!broadcastScheduleContextCurrent(state)) return;
    console.error('Error saving schedule');
    showNotification('スケジュールの保存に失敗しました', 'error');
  } finally { finishBroadcastScheduleSave(state); }
}

/**
 * Toggle schedule enabled/disabled
 */
async function toggleSchedule(scheduleId, button) {
  return runBroadcastScheduleAction('toggle', scheduleId, button);
}

/**
 * Edit schedule
 */
function editSchedule(scheduleId) {
  showScheduleModal(scheduleId);
}

/**
 * Delete schedule
 */
async function deleteSchedule(scheduleId, button) {
  return runBroadcastScheduleAction('delete', scheduleId, button);
}

// Store schedules globally
let broadcastSchedules = [];

/**
 * Handle image upload for schedule
 */
async function handleScheduleImageUpload(event) {
  return uploadBroadcastPreviewImage(event, 'schedule');
}

/**
 * Remove image preview for schedule
 */
function removeScheduleImagePreview() {
  clearBroadcastAuthenticatedImage(document.getElementById('schedule-image-preview-img'), document.getElementById('schedule-image-preview'));
  document.getElementById('schedule-image-id').value = '';
  document.getElementById('schedule-image-file').value = '';
  document.getElementById('schedule-image-preview').classList.add('hidden');
  document.getElementById('schedule-image-upload-status').classList.add('hidden');
  showNotification('画像を削除しました', 'info');
}

// ========== Survey & Roulette Functions ==========

// Cache for survey stats
let surveyStatsCache = {};
let surveyStatsCacheTime = null;
const SURVEY_CACHE_DURATION = 24 * 60 * 60 * 1000; // 24 hours
let surveyFilter = ''; // '', 'unreplied'

/**
 * Load survey statistics for all students (bulk fetch with cache)
 */
async function loadSurveyStats() {
  try {
    // Check cache
    if (surveyStatsCacheTime && (Date.now() - surveyStatsCacheTime < SURVEY_CACHE_DURATION)) {
      console.log('Using cached survey stats');
      updateAllSurveyDisplay();
      return;
    }
    
    console.log('Fetching survey stats from API...');
    const response = await axios.get(`${API_BASE}/api/survey/stats-all`);
    
    if (response.data.success) {
      surveyStatsCache = response.data.data;
      surveyStatsCacheTime = Date.now();
      console.log(`Survey stats loaded for ${Object.keys(surveyStatsCache).length} students`);
      updateAllSurveyDisplay();
    }
  } catch (error) {
    console.error('Error loading survey stats:', error);
  }
}

/**
 * Update all survey displays from cache
 */
function updateAllSurveyDisplay() {
  Object.keys(surveyStatsCache).forEach(studentId => {
    const stats = surveyStatsCache[studentId];
    updateSurveyStatsDisplay(studentId, stats);
    updateRouletteMarker(studentId, stats);
  });
}

/**
 * Test roulette draw (no Discord notification) - with animation
 */
async function testDrawRoulette(studentId) {
  try {
    console.log(`[Test Draw] Function called with studentId: ${studentId}`);
    
    if (!confirm('テスト抽選を実行します（Discord通知なし）。よろしいですか？')) {
      console.log('[Test Draw] User cancelled');
      return;
    }
    
    // Show roulette animation modal with spin button
    showRouletteModal(studentId);
    
    console.log(`[Test Draw] Modal shown for student: ${studentId}`);
    
    // テスト抽選では UI を更新しない（「抽選可能」状態を維持）
    // 本番抽選の結果のみが UI に反映される
    console.log('[Test Draw] Test draw ready - user can spin the roulette');
  } catch (error) {
    console.error('[Test Draw] Error:', error);
    console.error('[Test Draw] Error details:', {
      message: error.message,
      response: error.response?.data,
      status: error.response?.status
    });
    showAlert('error', 'テスト抽選エラー: ' + (error.response?.data?.error || error.message));
  }
}

/**
 * Show prize box modal (luxury design)
 */
function showRouletteModal(studentId) {
  const student = surveyStatsCache[studentId];
  const studentName = student?.name || studentId;
  const probability = student?.resultScore === 'S' ? 100 : 50;
  
  const modalHtml = `
    <div id="rouletteModal" class="fixed inset-0 bg-gradient-to-br from-purple-900 via-pink-900 to-orange-900 bg-opacity-95 flex items-center justify-center z-50 animate-fade-in">
      <div class="bg-gradient-to-br from-white via-yellow-50 to-orange-50 rounded-3xl shadow-2xl p-12 max-w-xl w-full mx-4 relative overflow-hidden border-4 border-yellow-400">
        <!-- Decorative sparkles -->
        <div class="absolute top-4 left-4 text-yellow-400 text-2xl animate-pulse">✨</div>
        <div class="absolute top-4 right-4 text-yellow-400 text-2xl animate-pulse" style="animation-delay: 0.3s">✨</div>
        <div class="absolute bottom-4 left-4 text-yellow-400 text-2xl animate-pulse" style="animation-delay: 0.6s">✨</div>
        <div class="absolute bottom-4 right-4 text-yellow-400 text-2xl animate-pulse" style="animation-delay: 0.9s">✨</div>
        
        <div class="text-center relative z-10">
          <h2 class="text-4xl font-bold mb-3 text-transparent bg-clip-text bg-gradient-to-r from-purple-600 to-pink-600">${studentName}</h2>
          <p class="text-2xl mb-8 text-gray-700 font-semibold">🎁 アンケート特典 🎁</p>
          
          <!-- Gift box illustration -->
          <div id="giftBox" class="relative w-64 h-64 mx-auto mb-8">
            <div class="absolute inset-0 flex items-center justify-center">
              <div class="text-9xl transform hover:scale-110 transition-transform duration-300 cursor-pointer animate-bounce">
                🎁
              </div>
            </div>
          </div>
          
          <div id="prizeStatus" class="text-xl mb-6 text-gray-700 font-semibold">
            <i class="fas fa-hand-pointer animate-pulse mr-2"></i>
            開封して特典を確認しましょう！
          </div>
          
          <button 
            id="openButton" 
            onclick="openPrizeBox()" 
            class="px-12 py-4 bg-gradient-to-r from-yellow-400 via-orange-400 to-pink-500 text-white rounded-2xl font-bold text-xl hover:from-yellow-500 hover:via-orange-500 hover:to-pink-600 transition-all transform hover:scale-110 shadow-2xl animate-pulse"
          >
            <i class="fas fa-gift mr-3"></i>開封する
          </button>
          
          <!-- Result container (hidden initially) -->
          <div id="prizeResult" class="hidden mt-8">
            <div id="resultContent" class="text-6xl font-bold mb-6"></div>
            <div id="resultMessage" class="text-2xl mb-8 font-semibold"></div>
            <button 
              onclick="closeRouletteModal()" 
              class="px-8 py-3 bg-gradient-to-r from-gray-600 to-gray-700 text-white rounded-xl font-semibold hover:from-gray-700 hover:to-gray-800 transition-all transform hover:scale-105 shadow-lg"
            >
              <i class="fas fa-times mr-2"></i>閉じる
            </button>
          </div>
        </div>
      </div>
    </div>
    
    <style>
      @keyframes fade-in {
        from { opacity: 0; }
        to { opacity: 1; }
      }
      .animate-fade-in {
        animation: fade-in 0.5s ease-out;
      }
    </style>
  `;
  
  document.body.insertAdjacentHTML('beforeend', modalHtml);
}

/**
 * Open prize box and reveal result
 */
async function openPrizeBox() {
  const openButton = document.getElementById('openButton');
  const prizeStatus = document.getElementById('prizeStatus');
  const giftBox = document.getElementById('giftBox');
  
  if (openButton) openButton.disabled = true;
  if (prizeStatus) prizeStatus.innerHTML = '<i class="fas fa-spinner fa-spin mr-2"></i>開封中...';
  
  // Get student ID from modal
  const studentName = document.querySelector('#rouletteModal h2').textContent;
  const studentId = Object.keys(surveyStatsCache).find(id => surveyStatsCache[id]?.name === studentName);
  
  if (!studentId) {
    console.error('[Prize] Student ID not found');
    return;
  }
  
  try {
    // Call test draw API
    const response = await axios.post(`${API_BASE}/api/roulette/test-draw`, {
      studentId: studentId
    });
    
    if (response.data.success) {
      const result = response.data.data;
      
      // Animate gift box opening
      if (giftBox) {
        giftBox.style.transform = 'scale(1.5)';
        giftBox.style.opacity = '0';
        giftBox.style.transition = 'all 0.8s ease-out';
      }
      
      // Wait for animation
      await new Promise(resolve => setTimeout(resolve, 800));
      
      // Hide button and status
      if (openButton) openButton.style.display = 'none';
      if (prizeStatus) prizeStatus.classList.add('hidden');
      if (giftBox) giftBox.classList.add('hidden');
      
      // Show result
      showPrizeResult(result);
      
    } else {
      console.error('[Prize] API returned error:', response.data.error);
      if (prizeStatus) prizeStatus.innerHTML = '<i class="fas fa-exclamation-triangle text-red-500"></i> エラーが発生しました';
      if (openButton) openButton.disabled = false;
    }
  } catch (error) {
    console.error('[Prize] Error:', error);
    if (prizeStatus) prizeStatus.innerHTML = '<i class="fas fa-exclamation-triangle text-red-500"></i> エラーが発生しました';
    if (openButton) openButton.disabled = false;
  }
}

/**
 * Show prize result with celebration or sympathy
 */
async function showPrizeResult(result) {
  const resultContainer = document.getElementById('prizeResult');
  const resultContent = document.getElementById('resultContent');
  const resultMessage = document.getElementById('resultMessage');
  
  if (resultContainer && resultContent && resultMessage) {
    const isWin = result.result === '当たり';
    
    if (isWin) {
      // Celebration theme for winner
      resultContainer.parentElement.parentElement.className = 'bg-gradient-to-br from-yellow-100 via-orange-100 to-pink-100 rounded-3xl shadow-2xl p-12 max-w-xl w-full mx-4 relative overflow-hidden border-4 border-yellow-400';
      
      resultContent.innerHTML = `
        <div class="animate-bounce">
          <div class="text-8xl mb-4">🏆</div>
          <div class="text-transparent bg-clip-text bg-gradient-to-r from-yellow-500 via-orange-500 to-pink-500">当たり！</div>
        </div>
      `;
      
      resultMessage.innerHTML = `
        <div class="text-transparent bg-clip-text bg-gradient-to-r from-purple-600 to-pink-600">
          🎉 おめでとうございます！ 🎉<br>
          <span class="text-xl">特典をお送りします！</span>
        </div>
      `;
      
      // Add confetti effect
      createConfetti();
      
    } else {
      // Sympathy theme for loser
      resultContainer.parentElement.parentElement.className = 'bg-gradient-to-br from-gray-100 via-blue-50 to-purple-50 rounded-3xl shadow-2xl p-12 max-w-xl w-full mx-4 relative overflow-hidden border-4 border-gray-300';
      
      resultContent.innerHTML = `
        <div class="text-8xl mb-4 opacity-60">😢</div>
        <div class="text-gray-600">はずれ</div>
      `;
      
      resultMessage.innerHTML = `
        <div class="text-gray-600">
          残念でした...<br>
          <span class="text-xl">また次回チャレンジしてください！</span>
        </div>
      `;
    }
    
    resultContainer.classList.remove('hidden');
    resultContainer.style.animation = 'bounce 0.6s ease-out';
  }
}

/**
 * Create confetti animation for winners
 */
function createConfetti() {
  const colors = ['#FFD700', '#FFA500', '#FF69B4', '#FF1493', '#8B008B'];
  const confettiCount = 50;
  
  for (let i = 0; i < confettiCount; i++) {
    const confetti = document.createElement('div');
    confetti.style.position = 'fixed';
    confetti.style.width = '10px';
    confetti.style.height = '10px';
    confetti.style.backgroundColor = colors[Math.floor(Math.random() * colors.length)];
    confetti.style.left = Math.random() * window.innerWidth + 'px';
    confetti.style.top = '-10px';
    confetti.style.opacity = '1';
    confetti.style.transform = 'rotate(' + Math.random() * 360 + 'deg)';
    confetti.style.transition = 'all 3s ease-out';
    confetti.style.zIndex = '9999';
    confetti.style.pointerEvents = 'none';
    
    document.body.appendChild(confetti);
    
    // Animate falling
    setTimeout(() => {
      confetti.style.top = window.innerHeight + 'px';
      confetti.style.left = (parseFloat(confetti.style.left) + (Math.random() - 0.5) * 200) + 'px';
      confetti.style.opacity = '0';
      confetti.style.transform = 'rotate(' + (Math.random() * 720) + 'deg)';
    }, 100);
    
    // Remove after animation
    setTimeout(() => {
      confetti.remove();
    }, 3100);
  }
}

/**
 * Show roulette result with animation
 */
/**
 * Close roulette modal
 */
function closeRouletteModal() {
  const modal = document.getElementById('rouletteModal');
  if (modal) {
    modal.remove();
  }
}

/**
 * Reset all test roulette results
 * テスト抽選結果を全て削除し、生徒を「抽選可能」状態に戻す
 */
async function resetTestRouletteResults() {
  try {
    if (!confirm('全てのテスト抽選結果を削除します。\n生徒のUI表示が「抽選可能」に戻ります。\nよろしいですか？')) {
      return;
    }
    
    console.log('[Reset Test Roulette] Sending request to delete test results...');
    
    const response = await axios.post(`${API_BASE}/api/roulette/reset-test-results`);
    
    if (response.data.success) {
      const { deletedCount, studentCount, message } = response.data.data;
      console.log(`[Reset Test Roulette] Success: ${message}`);
      console.log(`[Reset Test Roulette] Deleted ${deletedCount} records for ${studentCount} students`);
      
      showAlert('success', message);
      
      // Refresh page data to reflect changes
      await refreshData();
    } else {
      console.error('[Reset Test Roulette] API returned error:', response.data.error);
      showAlert('error', 'テスト抽選リセットに失敗しました: ' + response.data.error);
    }
  } catch (error) {
    console.error('[Reset Test Roulette] Error:', error);
    showAlert('error', 'テスト抽選リセットエラー: ' + (error.response?.data?.error || error.message));
  }
}

/**
 * Load lesson completion status for all students in batch
 */
let lessonCompletionReadGeneration = 0;
async function loadLessonCompletionBatch() {
  const generation = ++lessonCompletionReadGeneration;
  const root = document.getElementById('content'), body = document.getElementById('student-table-body');
  if (!root || !body || !root.contains(body) || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) || currentPage !== 'reservations') return;
  const token = sessionToken, id = currentUser.id, role = currentUser.role;
  const tab = currentTab, subTab = activeSubTab, tutor = selectedTutor, countFilter = reservationCountFilter;
  const month = currentMonth.getTime(), search = studentSearchQuery;
  const filteredStudents = getFilteredStudents(), cache = lessonDates;
  const cells = Array.from(root.querySelectorAll('.lesson-completion-loading[data-student-id]'));
  const datesFor = studentId => Array.isArray(lessonDates[studentId]) ? lessonDates[studentId] : [];
  const snapshots = filteredStudents.map(student => {
    const dates = datesFor(student.student_id);
    return { student, studentId: student.student_id, entries: dates.map(entry => [entry, entry.date, entry.date?.getTime()]) };
  });
  const current = () => generation === lessonCompletionReadGeneration && sessionToken === token && currentUser?.id === id &&
    currentUser?.role === role && currentPage === 'reservations' && document.getElementById('content') === root &&
    document.getElementById('student-table-body') === body && root.contains(body) && currentTab === tab && activeSubTab === subTab &&
    selectedTutor === tutor && reservationCountFilter === countFilter && currentMonth.getTime() === month && studentSearchQuery === search && lessonDates === cache && (() => {
      const selected = getFilteredStudents();
      return selected.length === snapshots.length && snapshots.every((snapshot, i) => selected[i] === snapshot.student && snapshot.student.student_id === snapshot.studentId &&
        datesFor(snapshot.studentId).length === snapshot.entries.length &&
        snapshot.entries.every(([entry, date, time], j) => datesFor(snapshot.studentId)[j] === entry && entry.date === date && date?.getTime() === time));
    })() && cells.every(cell => root.contains(cell));
  try {
    const items = [];
    snapshots.forEach(({ studentId, entries }) => entries.forEach(([entry, date]) => {
      const year = date.getFullYear(), month = String(date.getMonth() + 1).padStart(2, '0'), day = String(date.getDate()).padStart(2, '0');
      items.push({ studentId, lessonDate: `${year}-${month}-${day}`, ...(entry.calendarEventId && globalThis.document?.querySelector?.('meta[name="tutor-portal-url"]') ? {calendarEventId:entry.calendarEventId} : {}) });
    }));
    if (!items.length) return;
    const response = await axios.post(`${API_BASE}/api/lesson-completion/batch`, { items });
    if (!current()) return;
    if (!response.data.success || !Array.isArray(response.data.data)) throw new Error('Completion lookup rejected');
    const expected = new Map(), grouped = new Map();
    items.forEach(item => {
      if (!expected.has(item.studentId)) expected.set(item.studentId, new Set());
      expected.get(item.studentId).add(item.lessonDate);
    });
    response.data.data.forEach(result => {
      if (!result || !expected.get(result.studentId)?.has(result.lessonDate)) return;
      if (!grouped.has(result.studentId)) grouped.set(result.studentId, []);
      grouped.get(result.studentId).push(result);
    });
    snapshots.forEach(({ studentId }) => updateLessonCompletionDisplay(studentId, grouped.get(studentId) || [], root));
  } catch {
    if (current()) console.error('[Lesson Completion] Error loading lesson completion');
  }
}

/**
 * Update lesson completion display for a student
 */
function updateLessonCompletionDisplay(studentId, completions, root = document.getElementById('content')) {
  const cell = root && Array.from(root.querySelectorAll('.lesson-completion-loading[data-student-id]'))
    .find(node => node.dataset.studentId === String(studentId));
  
  if (!cell) return;
  
  if (completions.length === 0) {
    cell.innerHTML = '<span class="text-gray-400">-</span>';
    return;
  }
  
  // Count completed lessons
  const completedCount = completions.filter(c => c.completed).length;
  const totalCount = completions.length;
  
  let html = '<div class="space-y-1">';
  
  // Show summary
  if (completedCount === totalCount) {
    html += `<div class="flex items-center justify-center gap-1 text-green-600 font-semibold">
      <i class="fas fa-check-circle"></i>
      <span>${completedCount}/${totalCount}</span>
    </div>`;
  } else if (completedCount === 0) {
    html += `<div class="flex items-center justify-center gap-1 text-red-600 font-semibold">
      <i class="fas fa-times-circle"></i>
      <span>${completedCount}/${totalCount}</span>
    </div>`;
  } else {
    html += `<div class="flex items-center justify-center gap-1 text-orange-600 font-semibold">
      <i class="fas fa-exclamation-circle"></i>
      <span>${completedCount}/${totalCount}</span>
    </div>`;
  }
  
  // Show details for each lesson
  completions.forEach(c => {
    const statusIcon = c.completed 
      ? '<i class="fas fa-check text-green-600"></i>' 
      : '<i class="fas fa-times text-red-600"></i>';
    // Ensure lessonDate is a string and extract M/D format
    const lessonDateStr = String(c.lessonDate);
    let dateStr;
    if (lessonDateStr.includes('-')) {
      // Format: YYYY-MM-DD -> M/D
      const parts = lessonDateStr.split('-');
      dateStr = `${parseInt(parts[1])}/${parseInt(parts[2])}`;
    } else {
      // Fallback
      dateStr = lessonDateStr.substring(5);
    }
    
    html += `<div class="text-xs text-gray-600 flex items-center justify-between gap-2">
      <span>${escapeHtml(String(dateStr))}</span>
      ${statusIcon}
    </div>`;
  });
  
  html += '</div>';
  
  cell.innerHTML = html;
}

/**
 * Load survey stats for a single student
 */
async function loadStudentSurveyStats(studentId) {
  try {
    const response = await axios.get(`${API_BASE}/api/survey/stats/${studentId}`);
    
    if (response.data.success) {
      const stats = response.data.data;
      updateSurveyStatsDisplay(studentId, stats);
      updateRouletteMarker(studentId, stats);
      return stats;
    }
  } catch (error) {
    console.error(`Error loading survey stats for ${studentId}:`, error);
    updateSurveyStatsDisplay(studentId, null);
    updateRouletteMarker(studentId, null);
  }
  return null;
}

/**
 * Update survey stats display in the table
 */
function updateSurveyStatsDisplay(studentId, stats) {
  const surveyCell = document.querySelector(`.survey-stats-loading[data-student-id="${studentId}"]`);
  const rouletteCell = document.querySelector(`.roulette-result-loading[data-student-id="${studentId}"]`);
  
  if (!surveyCell || !rouletteCell) {
    console.log(`[Survey Display] Cells not found for student: ${studentId}, surveyCell: ${!!surveyCell}, rouletteCell: ${!!rouletteCell}`);
    return;
  }
  
  if (!stats) {
    surveyCell.innerHTML = '<span class="text-gray-400">-</span>';
    rouletteCell.innerHTML = '<span class="text-gray-400">-</span>';
    return;
  }
  
  // Survey stats display (simplified)
  const responseCount = stats.responseCount || 0;
  const responseRate = stats.responseRate || 0;
  const respondedThisMonth = stats.respondedThisMonth || false;
  
  let surveyHtml = `
    <div class="text-xs">
      ${!respondedThisMonth ? '<span class="px-1 py-0.5 text-xs font-bold bg-red-500 text-white rounded">!</span>' : '<span class="text-green-500">✓</span>'}
      <div class="font-semibold text-blue-600">${responseRate}%</div>
    </div>
  `;
  
  // Add eligible badge if student is eligible
  if (stats.isEligible && stats.isEligible.isEligible) {
    surveyHtml += `
      <div class="mt-0.5 px-1 py-0.5 text-xs font-bold bg-yellow-400 text-white rounded">
        <i class="fas fa-gift"></i>
      </div>
    `;
  }
  
  surveyCell.innerHTML = surveyHtml;
  
  // Roulette result display
  const rouletteResult = stats.latestRouletteResult;
  const isEligible = stats.isEligible && stats.isEligible.isEligible;
  
  // Debug log for first 3 students
  if (window.rouletteDebugCount === undefined) window.rouletteDebugCount = 0;
  if (window.rouletteDebugCount < 3) {
    console.log(`[Roulette Debug] Student: ${stats.name} (${studentId})`);
    console.log(`  - Has roulette result:`, !!rouletteResult);
    console.log(`  - Is eligible:`, isEligible);
    console.log(`  - Eligibility reason:`, stats.isEligible?.reason);
    console.log(`  - Extension result:`, stats.extensionResult);
    console.log(`  - Status:`, stats.status);
    console.log(`  - Response rate:`, stats.responseRate);
    window.rouletteDebugCount++;
  }
  
  if (rouletteResult) {
    const isWin = rouletteResult.result === '当たり';
    
    rouletteCell.innerHTML = `
      <div class="text-xs font-semibold ${isWin ? 'text-red-500' : 'text-gray-500'}">
        <i class="fas ${isWin ? 'fa-trophy' : 'fa-times-circle'}"></i>
      </div>
    `;
    console.log(`[Roulette Display] Student ${studentId}: Result ${isWin ? 'WIN' : 'LOSE'} displayed`);
  } else if (stats.isEligible && stats.isEligible.isEligible) {
    // Eligible but not yet drawn
    rouletteCell.innerHTML = `
      <button 
        onclick="testDrawRoulette('${stats.studentId}')"
        class="px-1 py-0.5 bg-purple-500 hover:bg-purple-600 text-white text-xs rounded"
        title="テスト抽選"
      >
        <i class="fas fa-dice"></i>
      </button>
    `;
    console.log(`[Roulette Display] Student ${studentId}: Test draw button displayed (eligible)`);
  } else {
    rouletteCell.innerHTML = '<span class="text-gray-400 text-xs">-</span>';
    console.log(`[Roulette Display] Student ${studentId}: Not eligible or no result`);
  }
}

/**
 * Update roulette marker on reservation/today pages
 */
function updateRouletteMarker(studentId, stats) {
  const markerCell = document.querySelector(`.roulette-marker-loading[data-student-id="${studentId}"]`);
  
  if (!markerCell) return;
  
  if (!stats || !stats.isEligible || !stats.isEligible.isEligible) {
    markerCell.innerHTML = '';
    return;
  }
  
  // Determine marker color based on result_overall score
  const isS = stats.resultScore === 'S';
  const probability = isS ? 100 : 50;
  const colorClass = isS ? 'text-yellow-500' : 'text-green-500';
  const bgClass = isS ? 'bg-yellow-100 border-yellow-500' : 'bg-green-100 border-green-500';
  
  markerCell.innerHTML = `
    <span 
      class="inline-flex items-center px-2 py-1 rounded-full text-xs font-bold border-2 ${bgClass} ${colorClass} animate-pulse"
      title="アンケート特典対象 (抽選確率: ${probability}%)"
    >
      <i class="fas fa-dice text-base mr-1"></i>
      ${probability}%
    </span>
  `;
}

// ========== Survey Filter ==========

/**
 * Toggle survey filter for unreplied students this month
 */
function toggleSurveyFilter() {
  surveyFilter = surveyFilter === 'unreplied' ? '' : 'unreplied';
  
  console.log('[Survey Filter] Toggled to:', surveyFilter);
  console.log('[Survey Filter] Cache has', Object.keys(surveyStatsCache).length, 'students');
  
  // Re-render student page
  if (typeof renderStudentsPage === 'function') {
    renderStudentsPage();
  }
  
  showNotification(
    surveyFilter === 'unreplied' ? '今月未回答の生徒のみ表示' : 'フィルター解除',
    'info'
  );
}

// ========== Survey Notification Toggle ==========

let surveyNotificationEnabled = false;

/**
 * Load survey notification setting
 */
async function loadSurveyNotificationSetting() {
  try {
    const response = await axios.get(`${API_BASE}/api/settings/survey_notification_enabled`);
    
    if (response.data.success) {
      surveyNotificationEnabled = response.data.data.setting_value === 'true';
      updateSurveyToggleUI();
    }
  } catch (error) {
    console.error('Error loading survey notification setting:', error);
  }
}

/**
 * Toggle survey notification ON/OFF
 */
async function toggleSurveyNotification() {
  try {
    const newValue = !surveyNotificationEnabled;
    
    const response = await axios.put(
      `${API_BASE}/api/settings/survey_notification_enabled`,
      {
        value: newValue.toString(),
        updatedBy: currentUser.tutorName || currentUser.email
      }
    );
    
    if (response.data.success) {
      surveyNotificationEnabled = newValue;
      updateSurveyToggleUI();
      
      showNotification(
        `特典通知を${newValue ? 'ON' : 'OFF'}にしました`,
        newValue ? 'success' : 'info'
      );
    }
  } catch (error) {
    console.error('Error toggling survey notification:', error);
    showNotification('特典通知の切り替えに失敗しました', 'error');
  }
}

/**
 * Update survey toggle UI
 */
function updateSurveyToggleUI() {
  const toggle = document.getElementById('survey-notification-toggle');
  const indicator = document.getElementById('survey-toggle-indicator');
  const label = document.getElementById('survey-toggle-label');
  
  if (!toggle || !indicator || !label) return;
  
  if (surveyNotificationEnabled) {
    // ON state
    toggle.classList.remove('bg-gray-400');
    toggle.classList.add('bg-green-500');
    indicator.classList.add('translate-x-5');
    label.textContent = 'ON';
  } else {
    // OFF state
    toggle.classList.remove('bg-green-500');
    toggle.classList.add('bg-gray-400');
    indicator.classList.remove('translate-x-5');
    label.textContent = 'OFF';
  }
}

// ========================================
// VQ診断管理
// ========================================

let vqDiagnosisEnabled = false;
let vqDiagnosisHistory = [];
let vqDiagnosisImages = [];

/**
 * VQ診断管理ページをレンダリング
 */
async function renderVQDiagnosisPage() {
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  
  const content = document.getElementById('content');
  
  // 権限チェック：リーダー以上のみアクセス可能
  if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
    content.innerHTML = `
      <div class="max-w-2xl mx-auto">
        <div class="bg-red-50 border-l-4 border-red-500 rounded-lg p-6">
          <div class="flex items-center mb-4">
            <i class="fas fa-exclamation-triangle text-3xl text-red-600 mr-4"></i>
            <h3 class="text-xl font-bold text-red-800">アクセス権限がありません</h3>
          </div>
          <p class="text-red-700 mb-4">
            このページはリーダー以上の権限を持つユーザーのみアクセスできます。
          </p>
          <button onclick="changePage('today')" class="px-6 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition">
            <i class="fas fa-home mr-2"></i>ホームに戻る
          </button>
        </div>
      </div>
    `;
    return;
  }
  
  // ロード中表示
  content.innerHTML = `
    <div class="flex items-center justify-center py-12">
      <div class="text-center">
        <i class="fas fa-spinner fa-spin text-4xl text-purple-600 mb-4"></i>
        <p class="text-gray-600">VQ診断データを読み込み中...</p>
      </div>
    </div>
  `;
  
  // データ取得
  await loadVQDiagnosisData();
  
  // ページレンダリング
  content.innerHTML = `
    <div class="max-w-7xl mx-auto">
      <!-- Header -->
      <div class="bg-white rounded-lg shadow-md p-6 mb-6">
        <div class="flex items-center justify-between">
          <div>
            <h2 class="text-2xl font-bold text-gray-800 mb-2">
              <i class="fas fa-clipboard-check mr-3 text-purple-600"></i>
              VQ診断管理
            </h2>
            <p class="text-sm text-gray-600">
              VQ診断結果を自動的にDiscordに送信します
            </p>
          </div>
          
          <!-- System Toggle -->
          <div class="flex items-center gap-4">
            <span class="text-sm font-semibold text-gray-700">システム</span>
            <button 
              id="vq-diagnosis-toggle" 
              onclick="toggleVQDiagnosisSystem()"
              class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${vqDiagnosisEnabled ? 'bg-green-500' : 'bg-gray-400'}"
            >
              <span 
                id="vq-toggle-indicator"
                class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${vqDiagnosisEnabled ? 'translate-x-6' : 'translate-x-1'}"
              ></span>
            </button>
            <span id="vq-toggle-label" class="text-sm font-bold ${vqDiagnosisEnabled ? 'text-green-600' : 'text-gray-500'}">
              ${vqDiagnosisEnabled ? 'ON' : 'OFF'}
            </span>
          </div>
        </div>
        

      </div>
      
      <!-- Stats -->
      <div class="grid grid-cols-1 md:grid-cols-4 gap-4 mb-6">
        <div class="bg-white rounded-lg shadow-md p-6">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-600 mb-1">送信済み（全期間）</p>
              <p class="text-2xl font-bold text-gray-800">${vqDiagnosisHistory.filter(h => h.status === 'sent').length}件</p>
            </div>
            <i class="fas fa-check-circle text-3xl text-green-500"></i>
          </div>
        </div>
        
        <div class="bg-white rounded-lg shadow-md p-6">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-600 mb-1">エラー</p>
              <p class="text-2xl font-bold text-gray-800">${vqDiagnosisHistory.filter(h => h.status === 'error').length}件</p>
            </div>
            <i class="fas fa-exclamation-circle text-3xl text-red-500"></i>
          </div>
        </div>
        
        <div class="bg-white rounded-lg shadow-md p-6">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-600 mb-1">今月の送信</p>
              <p class="text-2xl font-bold text-gray-800">${getThisMonthVQCount()}件</p>
            </div>
            <i class="fas fa-calendar-alt text-3xl text-purple-500"></i>
          </div>
        </div>
        
        <div class="bg-white rounded-lg shadow-md p-6">
          <div class="flex items-center justify-between">
            <div>
              <p class="text-sm text-gray-600 mb-1">システム状態</p>
              <p class="text-lg font-bold ${vqDiagnosisEnabled ? 'text-green-600' : 'text-gray-500'}">
                ${vqDiagnosisEnabled ? '有効' : '無効'}
              </p>
            </div>
            <i class="fas fa-power-off text-3xl ${vqDiagnosisEnabled ? 'text-green-500' : 'text-gray-400'}"></i>
          </div>
        </div>
      </div>
      
      <!-- Image Settings Section -->
      <div class="bg-white rounded-lg shadow-md p-6 mb-6">
        <div class="mb-4">
          <h3 class="text-lg font-bold text-gray-800 mb-2">
            <i class="fas fa-image mr-2"></i>
            診断タイプ別画像設定
          </h3>
          <p class="text-sm text-gray-600">
            各診断タイプに対して、Discordで送信する画像URLを設定できます
          </p>
        </div>
        
        <!-- Add New Image Form -->
        <div class="bg-purple-50 rounded-lg p-4 mb-4">
          <h4 class="text-md font-semibold text-gray-800 mb-3">新規追加</h4>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-4">
            <input 
              type="text" 
              id="new-diagnosis-type"
              placeholder="診断タイプ（例: Vタイプ・型A）"
              class="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500"
            />
            <input 
              type="text" 
              id="new-image-url"
              placeholder="画像URL（https://...）"
              class="px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-purple-500"
            />
            <button 
              id="vq-image-save-btn" data-vq-image-action="save"
              class="px-4 py-2 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition font-semibold"
            >
              <i class="fas fa-plus mr-2"></i>追加
            </button>
          </div>
        </div>
        
        <!-- Image List -->
        <div class="space-y-2">
          ${vqDiagnosisImages.length === 0 ? `
            <div class="text-center py-6 text-gray-500">
              <i class="fas fa-info-circle mr-2"></i>
              画像設定はまだありません
            </div>
          ` : vqDiagnosisImages.map(img => renderVQImageSetting(img)).join('')}
        </div>
      </div>
      
      <!-- Manual Check Button -->
      <div class="bg-white rounded-lg shadow-md p-6 mb-6">
        <div class="flex items-center justify-between">
          <div>
            <h3 class="text-lg font-bold text-gray-800 mb-2">
              <i class="fas fa-sync-alt mr-2"></i>
              手動チェック
            </h3>
            <p class="text-sm text-gray-600">
              スプレッドシートから新規診断結果を即座にチェックして送信します（5分に1回自動実行）
            </p>
          </div>
          <button 
            onclick="manualCheckVQDiagnosis()"
            class="px-6 py-3 bg-purple-600 text-white rounded-lg hover:bg-purple-700 transition font-semibold"
          >
            <i class="fas fa-play mr-2"></i>今すぐチェック
          </button>
        </div>
      </div>
      
      <!-- Resend and Management Section -->
      <div class="grid grid-cols-1 md:grid-cols-2 gap-6 mb-6">
        <!-- Single Row Resend -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-lg font-bold text-gray-800 mb-2">
            <i class="fas fa-arrow-right mr-2 text-blue-600"></i>
            特定行を再送信
          </h3>
          <p class="text-sm text-gray-600 mb-4">
            スプレッドシートの指定行をR列の状態に関係なく再送信します
          </p>
          
          <div class="mb-4">
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              行番号（2以上）
            </label>
            <input 
              type="number" 
              id="vq-single-row" 
              min="2"
              placeholder="例: 595"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
            />
          </div>
          
          <button 
            onclick="resendVQSingleRow()"
            class="w-full px-6 py-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition font-semibold"
          >
            <i class="fas fa-paper-plane mr-2"></i>この行を再送信
          </button>
        </div>
        
        <!-- Range Resend -->
        <div class="bg-white rounded-lg shadow-md p-6">
          <h3 class="text-lg font-bold text-gray-800 mb-2">
            <i class="fas fa-arrow-down mr-2 text-indigo-600"></i>
            指定行から範囲再送信
          </h3>
          <p class="text-sm text-gray-600 mb-4">
            指定行から未送信（R列が「完了」でない）のレコードを順次送信
          </p>
          
          <div class="mb-4">
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              開始行番号（2以上）
            </label>
            <input 
              type="number" 
              id="vq-start-row" 
              min="2"
              placeholder="例: 595"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-indigo-500"
            />
          </div>
          
          <button 
            onclick="resendVQFromRow()"
            class="w-full px-6 py-3 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition font-semibold"
          >
            <i class="fas fa-paper-plane mr-2"></i>範囲再送信を実行
          </button>
        </div>
      </div>
      
      <!-- Test Send Button -->
      <div class="bg-white rounded-lg shadow-md p-6 mb-6 border-2 border-orange-200">
        <div class="mb-4">
          <h3 class="text-lg font-bold text-gray-800 mb-2">
            <i class="fas fa-flask mr-2 text-orange-600"></i>
            テスト送信
          </h3>
          <p class="text-sm text-gray-600 mb-3">
            スプレッドシートからランダムにレコードを選択してDiscordに送信します（R列の状態は無視）
          </p>
        </div>
        
        <div class="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              Discordチャンネル URL <span class="text-red-500">*</span>
            </label>
            <input 
              type="text" 
              id="test-channel-url"
              placeholder="https://discord.com/channels/1176426605309083678/1293539258069417994"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500"
              value="https://discord.com/channels/1176426605309083678/1293539258069417994"
            />
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              メンション先ユーザーID（オプション）
            </label>
            <input 
              type="text" 
              id="test-user-id"
              placeholder="766666980086120470"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-orange-500"
              value="766666980086120470"
            />
          </div>
        </div>
        
        <button 
          onclick="testSendVQDiagnosis()"
          class="px-6 py-3 bg-orange-600 text-white rounded-lg hover:bg-orange-700 transition font-semibold"
        >
          <i class="fas fa-paper-plane mr-2"></i>テスト送信
        </button>
      </div>
      
      <!-- History Table -->
      <div class="bg-white rounded-lg shadow-md overflow-hidden">
        <div class="p-6 border-b border-gray-200">
          <h3 class="text-lg font-bold text-gray-800">
            <i class="fas fa-history mr-2"></i>
            送信履歴
          </h3>
        </div>
        
        <div class="overflow-x-auto">
          <table class="w-full">
            <thead class="bg-gray-50">
              <tr>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">診断日</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">送信日時</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">学籍番号</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">生徒名</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">合計点</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">診断タイプ</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">概要</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">状態</th>
                <th class="px-6 py-3 text-left text-xs font-semibold text-gray-700 uppercase">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-gray-200">
              ${renderVQDiagnosisHistoryRows()}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;
}

/**
 * VQ診断データを読み込み
 */
async function loadVQDiagnosisData() {
  try {
    // システム状態を取得
    const statusResponse = await axios.get(`${API_BASE}/api/vq-diagnosis/status`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    vqDiagnosisEnabled = statusResponse.data.enabled;
    
    // 履歴を取得
    const historyResponse = await axios.get(`${API_BASE}/api/vq-diagnosis/history`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    vqDiagnosisHistory = historyResponse.data.history || [];
    
    // 画像設定を取得
    const imagesResponse = await axios.get(`${API_BASE}/api/vq-diagnosis/images`, {
      headers: { 'Authorization': `Bearer ${sessionToken}` }
    });
    vqDiagnosisImages = imagesResponse.data.images || [];
    
  } catch (error) {
    console.error('VQ診断データの読み込みエラー:', error);
    showNotification('データの読み込みに失敗しました', 'error');
  }
}

/**
 * VQ診断システムのON/OFFを切り替え
 */
async function toggleVQDiagnosisSystem() {
  try {
    const newState = !vqDiagnosisEnabled;
    
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/toggle`,
      { enabled: newState },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      vqDiagnosisEnabled = newState;
      updateVQDiagnosisToggle();
      showNotification(
        `VQ診断通知システムを${newState ? 'ON' : 'OFF'}にしました`,
        'success'
      );
      
      // ページを再読み込み
      await renderVQDiagnosisPage();
    }
    
  } catch (error) {
    console.error('システム状態の切り替えエラー:', error);
    showNotification('システム状態の切り替えに失敗しました', 'error');
  }
}

/**
 * VQ診断トグルUIを更新
 */
function updateVQDiagnosisToggle() {
  const toggle = document.getElementById('vq-diagnosis-toggle');
  const indicator = document.getElementById('vq-toggle-indicator');
  const label = document.getElementById('vq-toggle-label');
  
  if (!toggle || !indicator || !label) return;
  
  if (vqDiagnosisEnabled) {
    // ON state
    toggle.classList.remove('bg-gray-400');
    toggle.classList.add('bg-green-500');
    indicator.classList.add('translate-x-6');
    label.textContent = 'ON';
    label.classList.remove('text-gray-500');
    label.classList.add('text-green-600');
  } else {
    // OFF state
    toggle.classList.remove('bg-green-500');
    toggle.classList.add('bg-gray-400');
    indicator.classList.remove('translate-x-6');
    label.textContent = 'OFF';
    label.classList.remove('text-green-600');
    label.classList.add('text-gray-500');
  }
}

/**
 * 今月のVQ診断送信数を取得
 */
function getThisMonthVQCount() {
  const now = new Date();
  const thisMonth = now.getMonth();
  const thisYear = now.getFullYear();
  
  return vqDiagnosisHistory.filter(h => {
    const sentDate = new Date(h.sent_at);
    return sentDate.getMonth() === thisMonth && 
           sentDate.getFullYear() === thisYear &&
           h.status === 'sent';
  }).length;
}

/**
 * VQ診断履歴テーブルの行をレンダリング
 */
function renderVQDiagnosisHistoryRows() {
  if (vqDiagnosisHistory.length === 0) {
    return `
      <tr>
        <td colspan="9" class="px-6 py-8 text-center text-gray-500">
          <i class="fas fa-inbox text-4xl mb-2"></i>
          <p>送信履歴がありません</p>
        </td>
      </tr>
    `;
  }
  
  return vqDiagnosisHistory.map(record => {
    const statusColor = record.status === 'sent' ? 'green' : 'red';
    const statusIcon = record.status === 'sent' ? 'check-circle' : 'exclamation-circle';
    const statusText = record.status === 'sent' ? '送信済み' : 'エラー';
    
    const overviewShort = (record.overview || '').length > 40 
      ? record.overview.substring(0, 40) + '...' 
      : record.overview;
    
    const studentIdCode = record.student_id_code || '-';
    const diagnosisDate = record.diagnosis_date || '-';
    const rowId = Number(record.id);
    const validRowId = Number.isSafeInteger(rowId) && rowId > 0;
    
    return `
      <tr class="hover:bg-gray-50">
        <td class="px-6 py-4 text-sm text-gray-900">
          ${escapeHtml(diagnosisDate)}
        </td>
        <td class="px-6 py-4 text-sm text-gray-900">
          ${formatDateTime(record.sent_at)}
        </td>
        <td class="px-6 py-4 text-sm text-gray-900">
          <button 
            data-student-history-action="vq" data-student-history-id="${escapeHtml(studentIdCode).replace(/"/g, '&quot;')}"
            class="text-blue-600 hover:underline font-mono"
            title="この生徒の全履歴を表示"
          >
            ${escapeHtml(studentIdCode)}
          </button>
        </td>
        <td class="px-6 py-4 text-sm font-medium text-gray-900">
          ${escapeHtml(record.student_name)}
        </td>
        <td class="px-6 py-4 text-sm text-gray-900">
          <span class="font-bold text-purple-600">${escapeHtml(String(record.total_score ?? ''))}点</span>
        </td>
        <td class="px-6 py-4 text-sm text-gray-900">
          <span class="px-2 py-1 bg-purple-100 text-purple-800 rounded-full text-xs font-semibold">
            ${escapeHtml(record.diagnosis_type)}
          </span>
        </td>
        <td class="px-6 py-4 text-sm text-gray-600">
          ${escapeHtml(overviewShort)}
        </td>
        <td class="px-6 py-4 text-sm">
          <span class="inline-flex items-center px-2 py-1 rounded-full text-xs font-semibold bg-${statusColor}-100 text-${statusColor}-800">
            <i class="fas fa-${statusIcon} mr-1"></i>
            ${statusText}
          </span>
          ${record.error_message ? `<p class="text-xs text-red-600 mt-1">${escapeHtml(record.error_message)}</p>` : ''}
        </td>
        <td class="px-6 py-4 text-sm">
          <div class="flex gap-2">
            <button 
              ${validRowId ? `data-vq-history-action="resend" data-vq-history-id="${rowId}"` : 'disabled'}
              class="px-3 py-1 bg-purple-600 text-white rounded hover:bg-purple-700 transition text-xs"
              title="再送信"
            >
              <i class="fas fa-redo mr-1"></i>再送信
            </button>
            <button 
              ${validRowId ? `data-vq-history-action="delete" data-vq-history-id="${rowId}"` : 'disabled'}
              class="px-3 py-1 bg-red-500 text-white rounded hover:bg-red-600 transition text-xs"
              title="履歴を削除"
            >
              <i class="fas fa-trash"></i>
            </button>
          </div>
        </td>
      </tr>
    `;
  }).join('');
}

/**
 * VQ診断を再送信
 */
async function resendVQDiagnosis(id) {
  if (!confirm('この診断結果を再送信しますか？')) {
    return;
  }
  
  try {
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/resend/${id}`,
      {},
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      showNotification('再送信しました', 'success');
      await renderVQDiagnosisPage();
    }
    
  } catch (error) {
    console.error('再送信エラー');
    showNotification(
      '再送信に失敗しました',
      'error'
    );
  }
}

/**
 * 日時フォーマット（YYYY-MM-DD HH:MM）
 */
function formatDateTime(dateStr) {
  if (!dateStr) return '-';
  const date = new Date(dateStr);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

/**
 * HTMLエスケープ
 */
function escapeHtml(text) {
  if (!text) return '';
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

/**
 * 生徒別のVQ診断履歴を表示
 */
async function showStudentVQHistory(studentId) {
  const state = beginStudentVQHistoryRead(studentId);
  if (!state) return;
  try {

    
    const response = await axios.get(
      `${API_BASE}/api/vq-diagnosis/student/${encodeURIComponent(studentId)}`,
      { headers: { 'Authorization': `Bearer ${state.token}` } }
    );
    

    
    if (!studentVQHistoryReadCurrent(state)) return;
    const history = response.data.history || [];
    

    
    if (history.length === 0) {
      showNotification('この生徒の診断履歴はありません', 'info');
      return;
    }
    
    // モーダルで表示
    const modal = document.createElement('div');
    modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50';
    modal.setAttribute('data-student-vq-history', '');
    modal.innerHTML = `
      <div class="bg-white rounded-lg shadow-xl max-w-6xl w-full mx-4 max-h-[90vh] overflow-y-auto">
        <div class="p-6 border-b border-gray-200 flex items-center justify-between sticky top-0 bg-white">
          <h3 class="text-xl font-bold text-gray-800">
            <i class="fas fa-history mr-2 text-purple-600"></i>
            ${escapeHtml(history[0].student_name)} さんの診断履歴（全${history.length}件）
          </h3>
          <button data-student-history-action="close-vq" class="text-gray-500 hover:text-gray-700">
            <i class="fas fa-times text-2xl"></i>
          </button>
        </div>
        
        <div class="p-6">
          <!-- Charts Section -->
          ${history.length > 0 ? `
            <div class="grid grid-cols-1 ${history.length > 1 ? 'md:grid-cols-2' : ''} gap-6 mb-6">
              <!-- Radar Chart (Latest) -->
              <div class="bg-purple-50 rounded-lg p-4">
                <h4 class="text-md font-semibold text-gray-800 mb-3 text-center">
                  <i class="fas fa-chart-radar mr-2"></i>
                  最新の正解率（${escapeHtml(history[0].diagnosis_date || '日付不明')}）
                </h4>
                <canvas id="vq-radar-chart" style="max-height: 300px;"></canvas>
              </div>
              
              <!-- Line Chart (Trend) - Only if multiple records -->
              ${history.length > 1 ? `
                <div class="bg-blue-50 rounded-lg p-4">
                  <h4 class="text-md font-semibold text-gray-800 mb-3 text-center">
                    <i class="fas fa-chart-line mr-2"></i>
                    スコア推移（全${history.length}回）
                  </h4>
                  <canvas id="vq-trend-chart" style="max-height: 300px;"></canvas>
                </div>
              ` : ''}
            </div>
          ` : ''}
          
          <div class="space-y-4">
            ${history.map((record, index) => `
              <div class="border border-gray-200 rounded-lg p-4 ${record.status === 'sent' ? 'bg-green-50' : 'bg-red-50'}">
                <div class="flex items-start justify-between mb-2">
                  <div>
                    <span class="text-sm font-semibold text-gray-700">診断 ${history.length - index}回目</span>
                    ${record.diagnosis_date ? `<span class="ml-3 text-sm text-gray-600">診断日: ${escapeHtml(record.diagnosis_date)}</span>` : ''}
                  </div>
                  <span class="px-2 py-1 rounded-full text-xs font-semibold ${record.status === 'sent' ? 'bg-green-100 text-green-800' : 'bg-red-100 text-red-800'}">
                    ${record.status === 'sent' ? '送信済み' : 'エラー'}
                  </span>
                </div>
                
                <div class="grid grid-cols-2 md:grid-cols-4 gap-4 mb-3">
                  <div>
                    <p class="text-xs text-gray-600">合計点</p>
                    <p class="text-lg font-bold text-purple-600">${escapeHtml(String(record.total_score ?? ''))}点</p>
                  </div>
                  <div>
                    <p class="text-xs text-gray-600">SNS</p>
                    <p class="text-sm font-semibold text-blue-600">${escapeHtml(String(record.sns_score || 0))}点</p>
                  </div>
                  <div>
                    <p class="text-xs text-gray-600">配信</p>
                    <p class="text-sm font-semibold text-green-600">${escapeHtml(String(record.streaming_score || 0))}点</p>
                  </div>
                  <div>
                    <p class="text-xs text-gray-600">収益</p>
                    <p class="text-sm font-semibold text-amber-600">${escapeHtml(String(record.revenue_score || 0))}点</p>
                  </div>
                </div>
                
                <div class="mb-3">
                  <p class="text-xs text-gray-600 mb-1">診断タイプ</p>
                  <span class="px-3 py-1 bg-purple-100 text-purple-800 rounded-full text-sm font-semibold">
                    ${escapeHtml(record.diagnosis_type)}
                  </span>
                </div>
                
                <!-- 正解率 -->
                <div class="mb-3 bg-white rounded-lg p-3 border border-gray-200">
                  <p class="text-xs text-gray-600 mb-2 font-semibold">正解率</p>
                  <div class="grid grid-cols-3 gap-3">
                    <div class="text-center">
                      <p class="text-xs text-gray-500">SNS</p>
                      <p class="text-lg font-bold text-blue-600">${escapeHtml(String(record.sns_accuracy || 0))}%</p>
                    </div>
                    <div class="text-center">
                      <p class="text-xs text-gray-500">配信</p>
                      <p class="text-lg font-bold text-green-600">${escapeHtml(String(record.streaming_accuracy || 0))}%</p>
                    </div>
                    <div class="text-center">
                      <p class="text-xs text-gray-500">収益</p>
                      <p class="text-lg font-bold text-amber-600">${escapeHtml(String(record.revenue_accuracy || 0))}%</p>
                    </div>
                  </div>
                </div>
                
                ${record.overview ? `
                  <div class="mb-3">
                    <p class="text-xs text-gray-600 mb-1">概要</p>
                    <p class="text-sm text-gray-700">${escapeHtml(record.overview)}</p>
                  </div>
                ` : ''}
                
                ${record.details ? `
                  <div class="mb-3">
                    <p class="text-xs text-gray-600 mb-1">詳細</p>
                    <p class="text-sm text-gray-700">${escapeHtml(record.details)}</p>
                  </div>
                ` : ''}
                
                ${record.error_message ? `
                  <div class="mt-3 p-2 bg-red-100 rounded border border-red-300">
                    <p class="text-xs text-red-800">
                      <i class="fas fa-exclamation-triangle mr-1"></i>
                      エラー: ${escapeHtml(record.error_message)}
                    </p>
                  </div>
                ` : ''}
              </div>
            `).join('')}
          </div>
        </div>
        
        <div class="p-6 border-t border-gray-200 bg-gray-50">
          <button 
            data-student-history-action="close-vq"
            class="w-full px-4 py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition"
          >
            閉じる
          </button>
        </div>
      </div>
    `;
    
    state.modal = modal;
    document.body.appendChild(modal);
    
    // チャートを描画（モーダルがDOMに追加された後）
    setTimeout(() => {
      if (studentVQHistoryReadCurrent(state) && document.body.contains(modal)) renderVQDiagnosisCharts(history);
    }, 100);
    
  } catch (error) {
    if (!studentVQHistoryReadCurrent(state)) return;
    clearStudentVQHistoryRead();
    console.error('生徒別履歴取得エラー');
    showNotification('履歴の取得に失敗しました', 'error');
  }
}

/**
 * VQ診断のチャートを描画
 */
function renderVQDiagnosisCharts(history) {
  if (history.length === 0) return;
  
  // 最新の診断結果（一番最初の要素）
  const latest = history[0];
  
  // レーダーチャート（最新結果 - 正解率%表示）
  const radarCanvas = document.getElementById('vq-radar-chart');
  if (radarCanvas) {
    new Chart(radarCanvas, {
      type: 'radar',
      data: {
        labels: ['SNS', '配信', '収益'],
        datasets: [{
          label: '正解率',
          data: [
            latest.sns_accuracy || 0,
            latest.streaming_accuracy || 0,
            latest.revenue_accuracy || 0
          ],
          backgroundColor: 'rgba(147, 51, 234, 0.2)',
          borderColor: 'rgba(147, 51, 234, 1)',
          borderWidth: 2,
          pointBackgroundColor: 'rgba(147, 51, 234, 1)',
          pointBorderColor: '#fff',
          pointHoverBackgroundColor: '#fff',
          pointHoverBorderColor: 'rgba(147, 51, 234, 1)'
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: true,
        scales: {
          r: {
            beginAtZero: true,
            min: 0,
            max: 100,
            ticks: {
              stepSize: 20,
              callback: function(value) {
                return value + '%';
              }
            }
          }
        },
        plugins: {
          legend: {
            display: false
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                return context.label + ': ' + context.parsed.r + '%';
              }
            }
          }
        }
      }
    });
  }
  
  // 推移グラフ（複数の診断結果がある場合のみ）
  if (history.length > 1) {
    const trendCanvas = document.getElementById('vq-trend-chart');
    if (trendCanvas) {
      // 古い順に並び替え（日付順）
      const sortedHistory = [...history].reverse();
      
      new Chart(trendCanvas, {
        type: 'line',
        data: {
          labels: sortedHistory.map((h, i) => `${i + 1}回目\n${h.diagnosis_date || ''}`),
          datasets: [
            {
              label: 'SNS',
              data: sortedHistory.map(h => h.sns_score || 0),
              borderColor: 'rgb(59, 130, 246)',
              backgroundColor: 'rgba(59, 130, 246, 0.1)',
              borderWidth: 2,
              tension: 0.3
            },
            {
              label: '配信',
              data: sortedHistory.map(h => h.streaming_score || 0),
              borderColor: 'rgb(16, 185, 129)',
              backgroundColor: 'rgba(16, 185, 129, 0.1)',
              borderWidth: 2,
              tension: 0.3
            },
            {
              label: '収益',
              data: sortedHistory.map(h => h.revenue_score || 0),
              borderColor: 'rgb(245, 158, 11)',
              backgroundColor: 'rgba(245, 158, 11, 0.1)',
              borderWidth: 2,
              tension: 0.3
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: true,
          scales: {
            y: {
              beginAtZero: true,
              min: 0,
              max: 100,
              ticks: {
                stepSize: 20
              },
              title: {
                display: true,
                text: 'スコア'
              }
            },
            x: {
              title: {
                display: true,
                text: '診断回数'
              }
            }
          },
          plugins: {
            legend: {
              display: true,
              position: 'top'
            },
            tooltip: {
              callbacks: {
                label: function(context) {
                  return context.dataset.label + ': ' + context.parsed.y + '点';
                }
              }
            }
          }
        }
      });
    }
  }
}

/**
 * 手動でVQ診断をチェック
 */
async function manualCheckVQDiagnosis() {
  try {
    showNotification('チェック中...', 'info');
    
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/check`,
      {},
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      const { processed, errors } = response.data;
      showNotification(
        `チェック完了: 送信 ${processed}件、エラー ${errors}件`,
        processed > 0 ? 'success' : 'info'
      );
      
      // ページを再読み込み
      if (processed > 0 || errors > 0) {
        await renderVQDiagnosisPage();
      }
    } else {
      showNotification(
        response.data.message || 'チェックに失敗しました',
        'error'
      );
    }
    
  } catch (error) {
    console.error('手動チェックエラー:', error);
    showNotification(
      error.response?.data?.error || 'チェックに失敗しました',
      'error'
    );
  }
}

/**
 * VQ診断タイプの画像設定を保存
 */
async function saveVQDiagnosisImage() {
  const state = beginVQImageSave();
  if (!state) return;
  try {
    const diagnosisType = state.typeInput.value.trim();
    const imageUrl = state.urlInput.value.trim();
    if (!diagnosisType || !vqImageSafeUrl(imageUrl)) {
      showNotification('診断タイプとhttpまたはhttpsの画像URLを入力してください', 'error');
      return;
    }
    const response = await axios.post(`${API_BASE}/api/vq-diagnosis/images`,
      { diagnosis_type: diagnosisType, image_url: imageUrl },
      { headers: { Authorization: `Bearer ${state.token}` } });
    if (!vqImageSaveCurrent(state)) return;
    if (!response.data.success) throw new Error('Image setting save failed');
    showNotification('画像設定を保存しました', 'success');
    state.typeInput.value = '';
    state.urlInput.value = '';
    await renderVQDiagnosisPage();
  } catch {
    if (vqImageSaveCurrent(state)) showNotification('画像設定の保存に失敗しました', 'error');
  } finally { finishVQImageSave(state); }
}

/**
 * VQ診断タイプの画像設定を削除
 */
async function deleteVQDiagnosisImage(imageId, button) {
  return runVQImageDelete(imageId, button);
}

/**
 * VQ診断のテスト送信
 */
async function testSendVQDiagnosis() {
  try {
    const channelUrl = document.getElementById('test-channel-url').value.trim();
    const userId = document.getElementById('test-user-id').value.trim();
    
    if (!channelUrl) {
      showNotification('チャンネルURLを入力してください', 'error');
      return;
    }
    
    if (!channelUrl.startsWith('https://discord.com/channels/')) {
      showNotification('正しいDiscordチャンネルURLを入力してください\n形式: https://discord.com/channels/SERVER_ID/CHANNEL_ID', 'error');
      return;
    }
    
    showNotification('テスト送信中...', 'info');
    
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/test`,
      { channelUrl, userId },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      const data = response.data.data;
      showNotification(
        `テスト送信成功！\n` +
        `行番号: ${data.rowNumber}\n` +
        `学籍番号: ${data.studentId}\n` +
        `診断タイプ: ${data.diagnosisType}\n` +
        `合計点: ${data.totalScore}点\n` +
        `履歴: ${data.historyCount}件\n` +
        `レーダー: ${data.hasRadarChart ? 'あり' : 'なし'}\n` +
        `推移: ${data.hasTrendChart ? 'あり' : 'なし'}\n` +
        `タイプ画像: ${data.hasTypeImage ? 'あり' : 'なし'}`,
        'success'
      );
    }
    
  } catch (error) {
    console.error('テスト送信エラー:', error);
    showNotification(
      error.response?.data?.error || 'テスト送信に失敗しました',
      'error'
    );
  }
}

/**
 * VQ診断 - 単独行を再送信
 */
async function resendVQSingleRow() {
  try {
    const rowNumber = parseInt(document.getElementById('vq-single-row').value);
    
    if (!rowNumber || rowNumber < 2) {
      showNotification('2以上の行番号を入力してください', 'error');
      return;
    }
    
    if (!confirm(`行 ${rowNumber} のデータをR列の状態に関係なく再送信しますか？`)) {
      return;
    }
    
    showNotification('再送信中...', 'info');
    
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/resend-single-row`,
      { rowNumber },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      showNotification(
        `再送信成功！\n` +
        `行番号: ${response.data.data.rowNumber}\n` +
        `学籍番号: ${response.data.data.studentId}\n` +
        `生徒名: ${response.data.data.studentName}\n` +
        `診断タイプ: ${response.data.data.diagnosisType}`,
        'success'
      );
      
      // 履歴を再読み込み
      await loadVQDiagnosisData();
      await renderVQDiagnosisPage();
    }
    
  } catch (error) {
    console.error('単独行再送信エラー:', error);
    showNotification(
      error.response?.data?.error || '再送信に失敗しました',
      'error'
    );
  }
}

/**
 * VQ診断 - 範囲再送信
 */
async function resendVQFromRow() {
  try {
    const startRow = parseInt(document.getElementById('vq-start-row').value);
    
    if (!startRow || startRow < 2) {
      showNotification('2以上の行番号を入力してください', 'error');
      return;
    }
    
    if (!confirm(`行 ${startRow} から未送信のレコードを再送信しますか？\nR列が「完了」でない行だけが対象です。`)) {
      return;
    }
    
    showNotification('範囲再送信中...（完了まで数分かかる場合があります）', 'info');
    
    const response = await axios.post(
      `${API_BASE}/api/vq-diagnosis/resend-from-row`,
      { startRow },
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      showNotification(
        `範囲再送信完了！\n` +
        `処理件数: ${response.data.data?.processed || 0}件\n` +
        `エラー件数: ${response.data.data?.errors || 0}件`,
        'success'
      );
      
      // 履歴を再読み込み
      await loadVQDiagnosisData();
      await renderVQDiagnosisPage();
    }
    
  } catch (error) {
    console.error('範囲再送信エラー:', error);
    showNotification(
      error.response?.data?.error || '範囲再送信に失敗しました',
      'error'
    );
  }
}

/**
 * VQ診断 - 履歴を削除
 */
async function deleteVQHistory(id, studentName) {
  try {
    if (!confirm(`${studentName} の履歴を削除しますか？\nこの操作は取り消せません。`)) {
      return;
    }
    
    showNotification('削除中...', 'info');
    
    const response = await axios.delete(
      `${API_BASE}/api/vq-diagnosis/history/${id}`,
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );
    
    if (response.data.success) {
      showNotification(`履歴を削除しました: ${escapeHtml(studentName)}`, 'success');
      
      // 履歴を再読み込み
      await loadVQDiagnosisData();
      await renderVQDiagnosisPage();
    }
    
  } catch (error) {
    console.error('履歴削除エラー');
    showNotification(
      '履歴の削除に失敗しました',
      'error'
    );
  }
}

// ===== Today's Lessons Date Navigation =====
function changeLessonDate(days) {
  currentLessonDate.setDate(currentLessonDate.getDate() + days);
  renderTodayLessonsPage();
}

function resetToToday() {
  currentLessonDate = new Date();
  renderTodayLessonsPage();
}

// ===== Lesson Report Modal =====
function showLessonReportModal(studentId, lessonDate, studentName, tutorName) {
  const portal = globalThis.document?.querySelector?.('meta[name="tutor-portal-url"]')?.content;
  // Check if report already exists
  const reportKey = `${studentId}-${lessonDate}`;
  const existingReport = portal ? null : lessonReportStatus[reportKey];
  
  const modal = document.createElement('div');
  modal.id = 'lessonReportModal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4';
  modal.innerHTML = `
    <div class="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[90vh] overflow-y-auto">
      <div class="p-6">
        <div class="flex justify-between items-center mb-6">
          <h2 class="text-2xl font-bold text-gray-800">
            <i class="fas fa-clipboard-check mr-2 text-green-600"></i>
            レッスン報告
          </h2>
          <button data-report-prepare-action="close" class="text-gray-400 hover:text-gray-600 transition">
            <i class="fas fa-times text-2xl"></i>
          </button>
        </div>
        
        <div class="mb-6 p-4 bg-blue-50 rounded-lg">
          <p class="text-sm text-gray-600">学籍番号: <span class="font-semibold">${escapeHtml(studentId)}</span></p>
          <p class="text-sm text-gray-600">生徒名: <span class="font-semibold">${escapeHtml(studentName)}</span></p>
          <p class="text-sm text-gray-600">担任Tutor: <span class="font-semibold">${escapeHtml(tutorName)}</span></p>
          <p class="text-sm text-gray-600">レッスン日: <span class="font-semibold">${escapeHtml(lessonDate)}</span></p>
        </div>
        
        <form id="lessonReportForm" class="space-y-6">
          ${portal ? `<div><label for="manualReservation" class="block text-sm font-semibold mb-2">対象予約</label>
            <select id="manualReservation" required class="w-full border rounded-lg px-4 py-2">
              <option value="">予約を確認中…</option>
            </select>
            <p id="manualReservationInfo" class="mt-2 text-sm text-gray-600" role="status"></p></div>` : ''}
          <!-- レッスン結果 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              レッスン結果 <span class="text-red-600">*</span>
            </label>
            <select id="lessonResult" required class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
              <option value="">選択してください</option>
              <option value="実施済み">実施済み</option>
              <option value="生徒様都合でリスケ">生徒様都合でリスケ</option>
              <option value="Tutor都合でリスケ">Tutor都合でリスケ</option>
              <option value="無断キャンセル">無断キャンセル</option>
            </select>
          </div>
          
          <div>
            <label for="missionSubmission" class="block text-sm font-semibold text-gray-700 mb-2">ミッション提出</label>
            <select id="missionSubmission" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
              <option value="">未選択</option>
              <option value="提出済み">提出済み</option>
              <option value="未提出">未提出</option>
              <option value="ミッションなし">ミッションなし</option>
            </select>
          </div>

          <!-- レッスン番号 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">
              レッスン番号 <span class="text-red-600">*</span>
            </label>
            <select id="lessonNumber" required data-report-pro-fields class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
              <option value="">選択してください</option>
              ${portal ? '<option value="0">0</option>' : ''}
              ${Array.from({length: 28}, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('')}
              <option value="PROプラン">PROプラン</option>
            </select>
          </div>
          
          <!-- PROプラン専用フィールド -->
          <div id="proFields" class="hidden space-y-6">
            <!-- カリキュラム -->
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-2">
                カリキュラム <span class="text-red-600">*</span>
              </label>
              <select id="proCurriculum" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
                <option value="">選択してください</option>
                <option value="【収益の最大化】YouTubeマネタイズ戦略">【収益の最大化】YouTubeマネタイズ戦略</option>
                <option value="【V体質化】 収益を生むグッズ販売戦略">【V体質化】 収益を生むグッズ販売戦略</option>
                <option value="【プロの登竜門】安定的な企業案件獲得術">【プロの登竜門】安定的な企業案件獲得術</option>
                <option value="【急成長】YouTubeバズコンテンツ量産術">【急成長】YouTubeバズコンテンツ量産術</option>
                <option value="【特化スキル】動画編集コース（標準編）">【特化スキル】動画編集コース（標準編）</option>
                <option value="【特化スキル】動画編集コース（アドバンス編）">【特化スキル】動画編集コース（アドバンス編）</option>
                <option value="【好きなことを極める】YouTube活動「伸び」の再設計図">【好きなことを極める】YouTube活動「伸び」の再設計図</option>
              </select>
            </div>
            
            <!-- テキスト番号 -->
            <div>
              <label class="block text-sm font-semibold text-gray-700 mb-2">
                テキスト番号 <span class="text-red-600">*</span>
              </label>
              <select id="proTextNumber" class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-green-500 focus:border-transparent">
                <option value="">選択してください</option>
                ${portal ? '<option value="0">0</option>' : ''}
                ${Array.from({length: 12}, (_, i) => `<option value="${i + 1}">${i + 1}</option>`).join('')}
              </select>
            </div>
          </div>
          
          <!-- ボタン -->
          <div class="flex gap-3 pt-4">
            <button type="button" data-report-prepare-action="close" class="flex-1 px-6 py-3 bg-gray-300 text-gray-700 font-semibold rounded-lg hover:bg-gray-400 transition">
              キャンセル
            </button>
            <button type="submit" class="flex-1 px-6 py-3 bg-green-600 text-white font-semibold rounded-lg hover:bg-green-700 transition">
              <i class="fas fa-save mr-2"></i>保存
            </button>
          </div>
        </form>
      </div>
    </div>
  `;
  
  document.body.appendChild(modal);
  
  // Load existing data if available
  if (portal) loadManualReservations(modal, studentId, lessonDate);
  if (existingReport) {
    document.getElementById('lessonResult').value = existingReport.lesson_result || '';
    document.getElementById('missionSubmission').value = existingReport.mission_submission ?? '';
    document.getElementById('lessonNumber').value = existingReport.lesson_number || '';
    
    if (existingReport.lesson_number === 'PROプラン') {
      document.getElementById('proCurriculum').value = existingReport.pro_curriculum || '';
      document.getElementById('proTextNumber').value = existingReport.pro_text_number || '';
      toggleProFields();
    }
  }
  
  // フォーム送信処理
  document.getElementById('lessonReportForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    await submitLessonReport(studentId, lessonDate, tutorName);
  });
}

async function loadManualReservations(modal, studentId, day) {
  const token = sessionToken;
  const select = modal.querySelector('#manualReservation');
  const info = modal.querySelector('#manualReservationInfo');
  const save = modal.querySelector('button[type="submit"]');
  save.disabled = true;
  try {
    const {data} = await axios.get(`${API_BASE}/api/lesson-reports/manual-options/${encodeURIComponent(day)}/${encodeURIComponent(studentId)}`,
      {headers:{Authorization:`Bearer ${token}`}});
    if (!modal.isConnected || sessionToken !== token) return;
    const {slots,reports} = data;
    if (!data.success || !Array.isArray(slots) || !Array.isArray(reports)) throw Error();
    if (slots.length && reports.some(r=>!r.portal_reservation_id)) {
      select.replaceChildren(new Option('要確認',''));
      info.textContent='予約に紐づかない日別報告があるため、管理者の照合が必要です。';
      return;
    }
    select.replaceChildren();
    if (!slots.length) select.add(new Option('予約なし（日別報告）','daily'));
    if (slots.length>1) select.add(new Option('対象の時刻を選択してください',''));
    for (const s of slots) {
      const report=reports.find(r=>r.portal_reservation_id===s.slot_id);
      const sameTime=slots.filter(x=>x.lesson_time===s.lesson_time).length>1;
      const label=(s.lesson_time||'時刻未設定')+(s.closed?'（変更前・リスケのみ）':'')+
        (sameTime?' #'+s.slot_id.slice(0,8):'')+(report?' ・報告済み':'');
      select.add(new Option(label,s.slot_id));
    }
    const fill=()=>{
      const row=reports.find(r=>(r.portal_reservation_id||'daily')===select.value);
      for(const [id,key] of [['lessonResult','lesson_result'],['lessonNumber','lesson_number'],
        ['missionSubmission','mission_submission'],['proCurriculum','pro_curriculum'],['proTextNumber','pro_text_number']])
        modal.querySelector('#'+id).value=row?.[key]??'';
      toggleProFields();
      save.disabled=!select.value;
      info.textContent=row?.report_origin==='portal'
        ? 'この予約にはポータルの報告があります。保存すると手動報告が優先され、原本は履歴に残ります。'
        : '同じ予約では中央管理の手動報告が優先されます。';
    };
    select.addEventListener('change',fill);
    fill();
  } catch {
    info.textContent='予約を取得できません。画面を開き直してください。';
  }
}

function toggleProFields() {
  const lessonNumber = document.getElementById('lessonNumber').value;
  const proFields = document.getElementById('proFields');
  const proCurriculum = document.getElementById('proCurriculum');
  const proTextNumber = document.getElementById('proTextNumber');
  
  if (lessonNumber === 'PROプラン') {
    proFields.classList.remove('hidden');
    proCurriculum.required = true;
    proTextNumber.required = true;
  } else {
    proFields.classList.add('hidden');
    proCurriculum.required = false;
    proTextNumber.required = false;
    proCurriculum.value = '';
    proTextNumber.value = '';
  }
}

function closeLessonReportModal() {
  const modal = document.getElementById('lessonReportModal');
  if (modal) {
    modal.remove();
  }
}

const studentProgressReads = new Map();
async function refreshReportedStudentProgress(studentId, currentSession) {
  const request = Symbol();
  studentProgressReads.set(studentId, request);
  const current = () => currentSession() && studentProgressReads.get(studentId) === request;
  try {
    const { data } = await axios.get(`${API_BASE}/api/students/${encodeURIComponent(studentId)}`);
    if (!current()) return;
    if (!data.success || data.data?.student_id !== studentId) throw new Error('Student progress unavailable');
    const student = students.find(row => row.student_id === studentId);
    if (student) {
      student.lesson_progress = data.data.lesson_progress;
      student.absence_count = data.data.absence_count;
    }
  } catch {
    if (current()) showNotification('レッスン報告は保存済みですが、進捗を再取得できませんでした', 'warning');
  } finally {
    if (studentProgressReads.get(studentId) === request) studentProgressReads.delete(studentId);
  }
}

async function submitLessonReport(studentId, lessonDate, tutorName) {
  const token = sessionToken;
  const userId = currentUser?.id;
  const currentSession = () => !!token && sessionToken === token && currentUser?.id === userId;
  const modal = document.getElementById('lessonReportModal');
  try {
    const lessonResult = document.getElementById('lessonResult').value;
    const missionSubmission = document.getElementById('missionSubmission').value;
    const lessonNumber = document.getElementById('lessonNumber').value;
    const proCurriculum = document.getElementById('proCurriculum').value;
    const proTextNumber = document.getElementById('proTextNumber').value;
    
    // バリデーション
    if (!lessonResult || !lessonNumber) {
      showNotification('必須項目を入力してください', 'error');
      return;
    }
    
    if (lessonNumber === 'PROプラン' && (!proCurriculum || !proTextNumber)) {
      showNotification('PROプランの場合、カリキュラムとテキスト番号を選択してください', 'error');
      return;
    }
    
    // API送信
    const reservation = modal?.querySelector?.('#manualReservation');
    if (reservation && !reservation.value) return;
    const response = await axios.post(`${API_BASE}/api/lesson-reports`, {
      ...(reservation ? {reservation_id:reservation.value==='daily'?null:reservation.value} : {}),
      student_id: studentId,
      lesson_date: lessonDate,
      lesson_result: lessonResult,
      mission_submission: missionSubmission || null,
      lesson_number: lessonNumber,
      pro_curriculum: proCurriculum || null,
      pro_text_number: proTextNumber || null,
      reported_by: currentUser?.email || 'unknown',
      tutor_name: tutorName || null
    }, {
      headers: {
        'Authorization': `Bearer ${token}`
      }
    });

    if (!currentSession()) return;
    
    if (response.data.success) {
      showNotification('レッスン報告を保存しました', 'success');
      
      // Update lesson report status cache
      const reportKey = `${studentId}-${lessonDate}`;
      lessonReportStatus[reportKey] = response.data.data;
      
      if (document.getElementById('lessonReportModal') === modal) closeLessonReportModal();
      await refreshReportedStudentProgress(studentId, currentSession);
      if (currentSession() && ['today', 'students', 'reservations', 'tutors', 'handover'].includes(currentPage)) {
        await renderApp().catch(() => console.warn('[Lesson reports] Saved report view could not be refreshed'));
      }
    } else {
      showNotification('保存に失敗しました: ' + response.data.error, 'error');
    }
  } catch (error) {
    if (!currentSession()) return;
    console.error('レッスン報告送信エラー:', error);
    showNotification(
      error.response?.data?.error || 'レッスン報告の保存に失敗しました',
      'error'
    );
  }
}

// ==========================================
// レッスン報告閲覧ページ
// ==========================================

// レッスン報告の検索フィルター状態
let reportFilters = {
  start_date: '',
  end_date: '',
  student_id: '',
  tutor_name: '',
  lesson_result: ''
};
let reportCurrentPage = 0;
const reportPageSize = 50;
let reportCsvExportRunning = false;

function lessonReportCsvCell(value) {
  let text = String(value ?? '');
  // Quoting alone does not stop spreadsheet formula execution.
  if (/^[\s\uFEFF]*[=+@-]/.test(text) || /^[\t\r\n]/.test(text)) text = "'" + text;
  return `"${text.replace(/"/g, '""')}"`;
}

function lessonReportCsvLine(report) {
  const timestamp = report.reported_at ? new Date(report.reported_at) : null;
  const reportedAt = timestamp && Number.isFinite(timestamp.getTime())
    ? timestamp.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', hour12: false }) : '';
  return [report.lesson_date, report.student_id, report.student_name, report.tutor_name,
    report.lesson_result, report.lesson_number, report.pro_curriculum, report.pro_text_number,
    report.reported_by, reportedAt].map(lessonReportCsvCell).join(',') + '\r\n';
}

async function exportLessonReportsCsv(button) {
  if (reportCsvExportRunning || !sessionToken || !currentUser ||
      !['admin', 'leader'].includes(currentUser.role) || currentPage !== 'lesson-reports') return;
  const filters = { ...reportFilters };
  const originalText = button.textContent;
  let downloadUrl;
  reportCsvExportRunning = true;
  button.disabled = true;
  button.textContent = 'CSVを作成中...';
  try {
    const parts = ['\uFEFF', ['レッスン日', '学籍番号', '生徒名', '担当Tutor', 'レッスン結果',
      'レッスン番号', 'PROカリキュラム', 'PROテキスト番号', '報告者', '報告日時（日本時間）']
      .map(lessonReportCsvCell).join(',') + '\r\n'];
    let offset = 0;
    let total;
    const seen = new Set();
    do {
      const params = new URLSearchParams({ limit: 500, offset });
      for (const key of ['start_date', 'end_date', 'student_id', 'tutor_name', 'lesson_result']) {
        if (filters[key]) params.append(key, filters[key]);
      }
      const response = await axios.get(`${API_BASE}/api/lesson-reports?${params.toString()}`);
      const data = response.data;
      if (!data?.success || !Array.isArray(data.data) || !Number.isSafeInteger(data.total) || data.total < 0) {
        throw new Error('レッスン報告を取得できませんでした。再度お試しください。');
      }
      if (data.total > 50000) throw new Error('出力対象が50,000件を超えています。期間などを絞り込んでください。');
      if (total !== undefined && total !== data.total) throw new Error('出力中に報告件数が変わりました。再度お試しください。');
      total = data.total;
      if (data.data.length > 500 || (data.data.length === 0 && offset < total)) {
        throw new Error('全件を取得できませんでした。再度お試しください。');
      }
      for (const report of data.data) {
        if (seen.has(report.id)) throw new Error('出力中に報告一覧が変わりました。再度お試しください。');
        seen.add(report.id);
        parts.push(lessonReportCsvLine(report));
      }
      offset += data.data.length;
      if (offset > total) throw new Error('出力中に報告一覧が変わりました。再度お試しください。');
      button.textContent = `CSVを作成中... ${offset}/${total}件`;
    } while (offset < total);
    if (total === 0) {
      showNotification('出力対象のレッスン報告がありません', 'info');
      return;
    }
    const blob = new Blob(parts, { type: 'text/csv;charset=utf-8;' });
    downloadUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = downloadUrl;
    const date = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
    link.download = `lesson_reports_${date}.csv`;
    document.body.appendChild(link);
    try { link.click(); } finally { link.remove(); }
    showNotification(`CSV出力完了: ${total}件`, 'success');
  } catch (error) {
    // Never expose Axios response bodies, headers or personal data in logs/UI.
    const message = error.response || error.request
      ? 'CSV出力に失敗しました。権限・通信状態を確認し、再度お試しください。'
      : error.message;
    showNotification(message, 'error');
  } finally {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl);
    button.disabled = false;
    button.textContent = originalText;
    reportCsvExportRunning = false;
  }
}

async function renderLessonReportsPage() {
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  
  const content = document.getElementById('content');
  
  // 権限チェック
  if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
    content.innerHTML = `
      <div class="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded relative" role="alert">
        <strong class="font-bold">アクセス権限がありません</strong>
        <span class="block sm:inline">このページはリーダー以上の権限が必要です。</span>
      </div>
    `;
    return;
  }
  
  content.innerHTML = `
    <div class="space-y-6">
      <!-- Header -->
      <div class="bg-white rounded-lg shadow-md p-6">
        <h2 class="text-2xl font-bold text-gray-800 mb-4">
          <i class="fas fa-clipboard-list mr-2"></i>レッスン報告閲覧
        </h2>
        
        <!-- Search Filters -->
        <div class="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
          <!-- 日付範囲 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">開始日</label>
            <input type="date" id="filter-start-date" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              value="${reportFilters.start_date}">
          </div>
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">終了日</label>
            <input type="date" id="filter-end-date" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              value="${reportFilters.end_date}">
          </div>
          
          <!-- 学籍番号 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">学籍番号</label>
            <input type="text" id="filter-student-id" 
              placeholder="部分一致検索"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              value="${reportFilters.student_id}">
          </div>
          
          <!-- Tutor名 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">担当Tutor</label>
            <input type="text" id="filter-tutor-name" 
              placeholder="部分一致検索"
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500"
              value="${reportFilters.tutor_name}">
          </div>
          
          <!-- レッスン結果 -->
          <div>
            <label class="block text-sm font-semibold text-gray-700 mb-2">レッスン結果</label>
            <select id="filter-lesson-result" 
              class="w-full px-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500">
              <option value="">すべて</option>
              <option value="実施済み" ${reportFilters.lesson_result === '実施済み' ? 'selected' : ''}>実施済み</option>
              <option value="生徒様都合でリスケ" ${reportFilters.lesson_result === '生徒様都合でリスケ' ? 'selected' : ''}>生徒様都合でリスケ</option>
              <option value="Tutor都合でリスケ" ${reportFilters.lesson_result === 'Tutor都合でリスケ' ? 'selected' : ''}>Tutor都合でリスケ</option>
              <option value="無断キャンセル" ${reportFilters.lesson_result === '無断キャンセル' ? 'selected' : ''}>無断キャンセル</option>
            </select>
          </div>
          
          <!-- 検索ボタン -->
          <div class="flex items-end">
            <button data-report-read-action="search"
              class="w-full px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
              <i class="fas fa-search mr-2"></i>検索
            </button>
          </div>
        </div>
        
        <!-- クイックフィルター -->
        <div class="flex gap-2 flex-wrap">
          <button data-report-read-action="export-csv"
            class="px-3 py-1 text-sm bg-green-600 hover:bg-green-700 text-white rounded transition disabled:opacity-50">
            CSVエクスポート（絞り込み全件）
          </button>
          <button data-report-read-action="quick-filter" data-report-period="today"
            class="px-3 py-1 text-sm bg-gray-100 hover:bg-gray-200 rounded transition">
            今日
          </button>
          <button data-report-read-action="quick-filter" data-report-period="week"
            class="px-3 py-1 text-sm bg-gray-100 hover:bg-gray-200 rounded transition">
            今週
          </button>
          <button data-report-read-action="quick-filter" data-report-period="month"
            class="px-3 py-1 text-sm bg-gray-100 hover:bg-gray-200 rounded transition">
            今月
          </button>
          <button data-report-read-action="clear-filters"
            class="px-3 py-1 text-sm bg-red-100 hover:bg-red-200 text-red-700 rounded transition">
            <i class="fas fa-times mr-1"></i>フィルタークリア
          </button>
        </div>
      </div>
      
      <!-- Results -->
      <div id="portal-corrections"></div>
      <div id="lesson-reports-results" class="bg-white rounded-lg shadow-md p-6">
        <div class="flex justify-center items-center py-8">
          <i class="fas fa-spinner fa-spin text-gray-400 text-3xl"></i>
        </div>
      </div>
    </div>
  `;
  
  // イベントリスナー設定
  document.getElementById('filter-start-date').addEventListener('change', (e) => {
    reportFilters.start_date = e.target.value;
  });
  document.getElementById('filter-end-date').addEventListener('change', (e) => {
    reportFilters.end_date = e.target.value;
  });
  document.getElementById('filter-student-id').addEventListener('input', (e) => {
    reportFilters.student_id = e.target.value;
  });
  document.getElementById('filter-tutor-name').addEventListener('input', (e) => {
    reportFilters.tutor_name = e.target.value;
  });
  document.getElementById('filter-lesson-result').addEventListener('change', (e) => {
    reportFilters.lesson_result = e.target.value;
  });
  
  // 初回検索実行
  await searchLessonReports();
}

async function searchLessonReports(page = 0) {
  globalThis.portalCorrections?.load();
  reportCurrentPage = page;
  const resultsContainer = document.getElementById('lesson-reports-results');
  
  resultsContainer.innerHTML = `
    <div class="flex justify-center items-center py-8">
      <i class="fas fa-spinner fa-spin text-gray-400 text-3xl"></i>
    </div>
  `;
  
  try {
    const params = new URLSearchParams({
      limit: reportPageSize,
      offset: page * reportPageSize
    });
    
    if (reportFilters.start_date) params.append('start_date', reportFilters.start_date);
    if (reportFilters.end_date) params.append('end_date', reportFilters.end_date);
    if (reportFilters.student_id) params.append('student_id', reportFilters.student_id);
    if (reportFilters.tutor_name) params.append('tutor_name', reportFilters.tutor_name);
    if (reportFilters.lesson_result) params.append('lesson_result', reportFilters.lesson_result);
    
    const response = await axios.get(`${API_BASE}/api/lesson-reports?${params.toString()}`);
    
    if (response.data.success) {
      renderLessonReportsTable(response.data);
    } else {
      throw new Error(response.data.error);
    }
  } catch (error) {
    console.error('レッスン報告取得エラー:', error);
    resultsContainer.innerHTML = `
      <div class="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded">
        <p class="font-bold">エラーが発生しました</p>
        <p class="text-sm">${error.message}</p>
      </div>
    `;
  }
}

function renderLessonReportsTable(data) {
  const resultsContainer = document.getElementById('lesson-reports-results');
  const { data: reports, count, total, limit, offset } = data;
  
  if (reports.length === 0) {
    resultsContainer.innerHTML = `
      <div class="text-center py-8 text-gray-500">
        <i class="fas fa-inbox text-4xl mb-2"></i>
        <p>該当するレッスン報告がありません</p>
      </div>
    `;
    return;
  }
  
  const totalPages = Math.ceil(total / limit);
  const currentPage = Math.floor(offset / limit);
  
  resultsContainer.innerHTML = `
    <!-- Summary -->
    <div class="mb-4 text-sm text-gray-600">
      検索結果: ${total}件中 ${offset + 1}～${Math.min(offset + count, total)}件を表示
    </div>
    
    <!-- Table -->
    <div class="overflow-x-auto">
      <table class="min-w-full divide-y divide-gray-200">
        <thead class="bg-gray-50">
          <tr>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン日</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">学籍番号</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">生徒名</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">担当Tutor</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン結果</th>
            <th scope="col" class="px-4 py-3 text-left text-xs font-medium text-gray-500 whitespace-nowrap">ミッション提出</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">レッスン番号</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">PROプラン</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">報告者</th>
            <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">報告日時</th>
          </tr>
        </thead>
        <tbody class="bg-white divide-y divide-gray-200">
          ${reports.map(report => renderLessonReportRow(report)).join('')}
        </tbody>
      </table>
    </div>
    
    <!-- Pagination -->
    ${totalPages > 1 ? `
      <div class="mt-4 flex justify-center items-center gap-2">
        <button 
          data-report-read-action="page" data-report-page="${currentPage - 1}"
          ${currentPage === 0 ? 'disabled' : ''}
          class="px-3 py-1 bg-gray-200 rounded hover:bg-gray-300 transition disabled:opacity-50 disabled:cursor-not-allowed">
          <i class="fas fa-chevron-left"></i>
        </button>
        
        <span class="px-4 py-1 text-sm text-gray-700">
          ${currentPage + 1} / ${totalPages}
        </span>
        
        <button 
          data-report-read-action="page" data-report-page="${currentPage + 1}"
          ${currentPage >= totalPages - 1 ? 'disabled' : ''}
          class="px-3 py-1 bg-gray-200 rounded hover:bg-gray-300 transition disabled:opacity-50 disabled:cursor-not-allowed">
          <i class="fas fa-chevron-right"></i>
        </button>
      </div>
    ` : ''}
  `;
}

function renderLessonReportRow(report) {
  const correction = globalThis.portalCorrections?.button(report) || '';
  const lessonResultClass = {
    '実施済み': 'bg-green-100 text-green-800',
    '生徒様都合でリスケ': 'bg-yellow-100 text-yellow-800',
    'Tutor都合でリスケ': 'bg-orange-100 text-orange-800',
    '無断キャンセル': 'bg-red-100 text-red-800'
  }[report.lesson_result] || 'bg-gray-100 text-gray-800';
  
  const proInfo = report.lesson_number === 'PROプラン' 
    ? `${escapeHtml(report.pro_curriculum || '-')}<br><span class="text-xs">テキスト${escapeHtml(report.pro_text_number || '-')}</span>`
    : '-';
  
  return `
    <tr class="hover:bg-gray-50">
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">${escapeHtml(report.lesson_date)}${report.lesson_time ? ' '+escapeHtml(report.lesson_time) : ''}${correction}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">${escapeHtml(report.student_id)}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">${escapeHtml(report.student_name || '-')}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${escapeHtml(report.tutor_name || '-')}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm">
        <span class="px-2 py-1 inline-flex text-xs leading-5 font-semibold rounded-full ${lessonResultClass}">
          ${escapeHtml(report.lesson_result)}${report.report_origin === 'auto' ? ' <span class="text-xs">（自動報告）</span>' : ''}
        </span>
      </td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-700">${escapeHtml(report.mission_submission ?? '—')}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">${escapeHtml(report.lesson_number)}</td>
      <td class="px-4 py-3 text-sm text-gray-600">${proInfo}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">${escapeHtml(report.reported_by || '-')}</td>
      <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-500">
        ${new Date(report.reported_at).toLocaleString('ja-JP')}
      </td>
    </tr>
  `;
}

function setQuickFilter(type) {
  const today = new Date();
  const startDate = new Date();
  
  switch (type) {
    case 'today':
      reportFilters.start_date = formatDateToYYYYMMDD(today);
      reportFilters.end_date = formatDateToYYYYMMDD(today);
      break;
    case 'week':
      const dayOfWeek = today.getDay();
      const monday = new Date(today);
      monday.setDate(today.getDate() - dayOfWeek + (dayOfWeek === 0 ? -6 : 1));
      reportFilters.start_date = formatDateToYYYYMMDD(monday);
      reportFilters.end_date = formatDateToYYYYMMDD(today);
      break;
    case 'month':
      startDate.setDate(1);
      reportFilters.start_date = formatDateToYYYYMMDD(startDate);
      reportFilters.end_date = formatDateToYYYYMMDD(today);
      break;
  }
  
  document.getElementById('filter-start-date').value = reportFilters.start_date;
  document.getElementById('filter-end-date').value = reportFilters.end_date;
  
  searchLessonReports();
}

function clearReportFilters() {
  reportFilters = {
    start_date: '',
    end_date: '',
    student_id: '',
    tutor_name: '',
    lesson_result: ''
  };
  
  document.getElementById('filter-start-date').value = '';
  document.getElementById('filter-end-date').value = '';
  document.getElementById('filter-student-id').value = '';
  document.getElementById('filter-tutor-name').value = '';
  document.getElementById('filter-lesson-result').value = '';
  
  searchLessonReports();
}

function formatDateToYYYYMMDD(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

// ===== Roulette Winners Page =====

async function renderRouletteWinnersPage() {
  // Permission check
  if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
    content.innerHTML = `
      <div class="bg-white rounded-lg shadow-md p-8 text-center">
        <i class="fas fa-lock text-6xl text-red-500 mb-4"></i>
        <h2 class="text-2xl font-bold text-gray-800 mb-2">アクセス権限がありません</h2>
        <p class="text-gray-600">このページはリーダー以上の権限が必要です。</p>
      </div>
    `;
    return;
  }

  content.innerHTML = `
    <div class="space-y-6">
      <!-- Page Header -->
      <div class="bg-gradient-to-r from-yellow-500 to-orange-600 rounded-lg shadow-lg p-6 text-white">
        <h1 class="text-3xl font-bold flex items-center gap-3">
          <i class="fas fa-trophy"></i>
          ルーレット特典送付済み一覧
        </h1>
        <p class="mt-2 text-yellow-100">
          アンケートスタンプラリーの特典を送付した生徒様の一覧です
        </p>
      </div>

      <!-- Tabs -->
      <div class="bg-white rounded-lg shadow-md">
        <div class="border-b border-gray-200">
          <nav class="flex -mb-px">
            <button onclick="switchRouletteTab('winners')" id="tab-winners" class="roulette-tab px-6 py-3 text-sm font-medium border-b-2 border-yellow-500 text-yellow-600">
              <i class="fas fa-trophy mr-2"></i>
              当たり生徒
            </button>
            <button onclick="switchRouletteTab('completed')" id="tab-completed" class="roulette-tab px-6 py-3 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
              <i class="fas fa-check-circle mr-2"></i>
              実施済み
            </button>
            <button onclick="switchRouletteTab('losers')" id="tab-losers" class="roulette-tab px-6 py-3 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
              <i class="fas fa-times-circle mr-2"></i>
              はずれ生徒
            </button>
            <button onclick="switchRouletteTab('unopened')" id="tab-unopened" class="roulette-tab px-6 py-3 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
              <i class="fas fa-envelope mr-2"></i>
              未開封
            </button>
            <button onclick="switchRouletteTab('template')" id="tab-template" class="roulette-tab px-6 py-3 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
              <i class="fas fa-file-alt mr-2"></i>
              メールテンプレート
            </button>
          </nav>
        </div>

        <!-- Loading State -->
        <div id="roulette-loading" class="p-12 text-center">
          <i class="fas fa-spinner fa-spin text-4xl text-blue-600 mb-4"></i>
          <p class="text-gray-600">データを読み込み中...</p>
        </div>

        <!-- Filter and Sort Controls -->
        <div id="roulette-filters" class="hidden p-4 bg-gray-50 border-b border-gray-200">
          <div class="flex flex-wrap gap-4 items-end">
            <!-- Filter Section -->
            <div class="flex-1 min-w-[200px]">
              <label class="block text-xs font-medium text-gray-700 mb-1">
                <i class="fas fa-filter mr-1"></i>フィルター
              </label>
              <div class="flex gap-2">
                <!-- Status Filter (Winners only) -->
                <select id="filter-status" class="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent" onchange="applyRouletteFilters()">
                  <option value="">すべての対応状況</option>
                  <option value="未連絡">未連絡</option>
                  <option value="連絡済み">連絡済み</option>
                  <option value="予約あり">予約あり</option>
                  <option value="実施済み">実施済み</option>
                </select>
                
                <!-- Staff Filter (Winners only) -->
                <select id="filter-staff" class="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent" onchange="applyRouletteFilters()">
                  <option value="">すべての担当者</option>
                  <option value="未割当">未割当</option>
                </select>
                
                <!-- Tutor Filter -->
                <select id="filter-tutor" class="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent" onchange="applyRouletteFilters()">
                  <option value="">すべてのTutor</option>
                </select>
              </div>
            </div>
            
            <!-- Sort Section -->
            <div class="flex-1 min-w-[200px]">
              <label class="block text-xs font-medium text-gray-700 mb-1">
                <i class="fas fa-sort mr-1"></i>ソート
              </label>
              <div class="flex gap-2">
                <select id="sort-field" class="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent" onchange="applyRouletteFilters()">
                  <option value="drawnAt">日時</option>
                  <option value="studentName">生徒名</option>
                  <option value="continuedMonths">継続月数</option>
                  <option value="probability">確率</option>
                  <option value="status">対応状況</option>
                </select>
                
                <select id="sort-order" class="px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent" onchange="applyRouletteFilters()">
                  <option value="desc">降順</option>
                  <option value="asc">昇順</option>
                </select>
              </div>
            </div>
            
            <!-- Search Section -->
            <div class="flex-1 min-w-[200px]">
              <label class="block text-xs font-medium text-gray-700 mb-1">
                <i class="fas fa-search mr-1"></i>検索
              </label>
              <input 
                type="text" 
                id="search-student" 
                placeholder="生徒名または学籍番号"
                class="w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:ring-2 focus:ring-yellow-500 focus:border-transparent"
                onkeyup="applyRouletteFilters()"
              >
            </div>
            
            <!-- Reset Button -->
            <div>
              <button 
                onclick="resetRouletteFilters()"
                class="px-4 py-2 text-sm bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition"
              >
                <i class="fas fa-redo mr-1"></i>リセット
              </button>
            </div>
          </div>
        </div>

        <!-- Content Area -->
        <div id="roulette-content" class="hidden p-6">
          <div class="flex justify-between items-center mb-4">
            <h2 class="text-xl font-bold text-gray-800">
              <i class="fas fa-list mr-2"></i>
              <span id="roulette-list-title">当たり生徒一覧</span>
            </h2>
            <div class="text-sm text-gray-600">
              表示: <span id="roulette-filtered-count" class="font-bold text-blue-600">0</span>名 / 
              全体: <span id="roulette-count" class="font-bold text-gray-600">0</span>名
            </div>
          </div>
          
          <div class="overflow-x-auto">
            <table class="min-w-full divide-y divide-gray-200">
              <thead class="bg-gray-50">
                <tr id="roulette-table-header">
                  <!-- Headers will be inserted dynamically -->
                </tr>
              </thead>
              <tbody id="roulette-table-body" class="bg-white divide-y divide-gray-200">
                <!-- Rows will be inserted here -->
              </tbody>
            </table>
          </div>
        </div>
        
        <!-- Email Template Content -->
        <div id="template-content" class="hidden p-6">
          <div class="max-w-3xl mx-auto">
            <div class="flex justify-between items-center mb-6">
              <h2 class="text-xl font-bold text-gray-800">
                <i class="fas fa-file-alt mr-2"></i>
                当選者向けメールテンプレート
              </h2>
              <button 
                onclick="copyEmailTemplate()"
                class="inline-flex items-center px-4 py-2 bg-blue-600 text-white text-sm font-semibold rounded-lg hover:bg-blue-700 transition shadow-md"
              >
                <i class="fas fa-copy mr-2"></i>
                コピー
              </button>
            </div>
            
            <div class="bg-gradient-to-br from-blue-50 to-indigo-50 rounded-lg border-2 border-blue-200 p-8 relative">
              <div class="absolute top-4 right-4">
                <span class="inline-flex items-center px-3 py-1 rounded-full text-xs font-semibold bg-blue-600 text-white">
                  <i class="fas fa-envelope mr-1"></i>
                  テンプレート
                </span>
              </div>
              
              <div id="email-template-text" class="prose prose-sm max-w-none">
                <div class="whitespace-pre-wrap font-sans text-gray-800 leading-relaxed" style="font-size: 15px;">お世話になっております！
スタンプラリー特典の当選おめでとうございます🎉 

<strong>特典として「弊社事務所マネージャーによる1時間コンサル権」を贈呈します！</strong>

つきましては下記URLよりコンサルのご予約をお取りください！
URL：○○

今月の予約が難しい場合は来月でも問題ございません！
ただし、<strong>3か月が経過すると権利が消失</strong>してしまいますのでご注意ください！</div>
              </div>
              
              <div class="mt-6 pt-6 border-t border-blue-200">
                <div class="flex items-start gap-3 text-sm text-gray-600">
                  <i class="fas fa-info-circle text-blue-500 mt-1"></i>
                  <div>
                    <p class="font-semibold text-gray-700 mb-1">使い方</p>
                    <ul class="space-y-1 text-xs">
                      <li>• 「コピー」ボタンでテンプレート全体をコピーできます</li>
                      <li>• 「URL：○○」の部分を実際の予約URLに置き換えてください</li>
                      <li>• 必要に応じて文面をカスタマイズしてください</li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  // Load winners data by default
  window.currentRouletteTab = 'winners';
  await loadRouletteData('winners');
}

// Switch between roulette tabs
function switchRouletteTab(tab) {
  // Update tab styles
  document.querySelectorAll('.roulette-tab').forEach(btn => {
    btn.classList.remove('border-yellow-500', 'text-yellow-600');
    btn.classList.add('border-transparent', 'text-gray-500');
  });
  
  const activeTab = document.getElementById(`tab-${tab}`);
  if (activeTab) {
    activeTab.classList.remove('border-transparent', 'text-gray-500');
    activeTab.classList.add('border-yellow-500', 'text-yellow-600');
  }
  
  window.currentRouletteTab = tab;
  
  // Reset filters when switching tabs
  const searchInput = document.getElementById('search-student');
  if (searchInput) searchInput.value = '';
  
  // Show template content directly without loading data
  if (tab === 'template') {
    const loadingEl = document.getElementById('roulette-loading');
    const contentEl = document.getElementById('roulette-content');
    const templateEl = document.getElementById('template-content');
    const filtersEl = document.getElementById('roulette-filters');
    
    if (loadingEl) loadingEl.classList.add('hidden');
    if (contentEl) contentEl.classList.add('hidden');
    if (filtersEl) filtersEl.classList.add('hidden');
    if (templateEl) templateEl.classList.remove('hidden');
  } else {
    const templateEl = document.getElementById('template-content');
    if (templateEl) templateEl.classList.add('hidden');
    loadRouletteData(tab);
  }
}

// Load roulette data based on tab
async function loadRouletteData(tab) {
  try {
    const loadingEl = document.getElementById('roulette-loading');
    const contentEl = document.getElementById('roulette-content');
    const templateEl = document.getElementById('template-content');
    
    loadingEl.classList.remove('hidden');
    contentEl.classList.add('hidden');
    if (templateEl) templateEl.classList.add('hidden');
    
    // Load consultation staff list if viewing winners or completed tab
    if ((tab === 'winners' || tab === 'completed') && !window.consultationStaffList) {
      try {
        const staffResponse = await axios.get(`${API_BASE}/api/users/consultation-staff`);
        if (staffResponse.data.success) {
          window.consultationStaffList = staffResponse.data.data;
          console.log('[Roulette] Loaded consultation staff:', window.consultationStaffList);
        }
      } catch (error) {
        console.error('[Roulette] Error loading consultation staff:', error);
        window.consultationStaffList = [];
      }
    }
    
    let endpoint = '';
    let title = '';
    
    if (tab === 'winners') {
      endpoint = '/api/roulette/winners?tab=winners';
      title = '当たり生徒一覧';
    } else if (tab === 'completed') {
      endpoint = '/api/roulette/winners?tab=completed';
      title = '実施済み一覧';
    } else if (tab === 'losers') {
      endpoint = '/api/roulette/losers';
      title = 'はずれ生徒一覧';
    } else if (tab === 'unopened') {
      endpoint = '/api/roulette/unopened';
      title = '未開封一覧';
    }
    
    const response = await axios.get(`${API_BASE}${endpoint}`);
    
    if (!response.data.success) {
      showNotification('データの読み込みに失敗しました', 'error');
      return;
    }

    const data = response.data.data;
    console.log(`✅ Loaded ${data.length} records for ${tab}`);
    
    // Store data globally for filtering
    window.currentRouletteData = data;
    window.currentRouletteRawData = data;

    loadingEl.classList.add('hidden');
    contentEl.classList.remove('hidden');
    
    // Show/hide filters based on tab
    const filtersEl = document.getElementById('roulette-filters');
    if (filtersEl) {
      if (tab === 'winners' || tab === 'completed' || tab === 'losers' || tab === 'unopened') {
        filtersEl.classList.remove('hidden');
        
        // Populate tutor filter
        const tutorFilter = document.getElementById('filter-tutor');
        if (tutorFilter) {
          const uniqueTutors = [...new Set(data.map(row => row.homeroom_tutor).filter(t => t))].sort();
          tutorFilter.innerHTML = '<option value="">すべてのTutor</option>' +
            uniqueTutors.map(tutor => `<option value="${tutor}">${getTutorDisplayName(tutor)}</option>`).join('');
        }
        
        // Populate staff filter for winners and completed
        if (tab === 'winners' || tab === 'completed') {
          const staffFilter = document.getElementById('filter-staff');
          if (staffFilter && window.consultationStaffList) {
            staffFilter.innerHTML = '<option value="">すべての担当者</option><option value="未割当">未割当</option>' +
              window.consultationStaffList.map(staff => `<option value="${staff}">${staff}</option>`).join('');
          }
          
          // Show status and staff filters
          document.getElementById('filter-status')?.parentElement?.classList.remove('hidden');
          document.getElementById('filter-staff')?.parentElement?.classList.remove('hidden');
        } else {
          // Hide status and staff filters for non-winners/completed
          document.getElementById('filter-status')?.parentElement?.classList.add('hidden');
          document.getElementById('filter-staff')?.parentElement?.classList.add('hidden');
        }
      } else {
        filtersEl.classList.add('hidden');
      }
    }
    
    document.getElementById('roulette-list-title').textContent = title;
    document.getElementById('roulette-count').textContent = data.length;
    document.getElementById('roulette-filtered-count').textContent = data.length;

    renderRouletteTable(tab, data);

  } catch (error) {
    console.error('❌ Error loading roulette data:', error);
    showNotification('データの読み込みに失敗しました', 'error');
    
    const loadingEl = document.getElementById('roulette-loading');
    if (loadingEl) {
      loadingEl.innerHTML = `
        <div class="text-center text-red-600">
          <i class="fas fa-exclamation-circle text-4xl mb-4"></i>
          <p class="font-semibold">データの読み込みに失敗しました</p>
          <p class="text-sm mt-2">${error.message}</p>
        </div>
      `;
    }
  }
}

// Render roulette table based on tab type
function renderRouletteTable(tab, data) {
  const tableHeader = document.getElementById('roulette-table-header');
  const tableBody = document.getElementById('roulette-table-body');
  
  // Common headers
  let headers = `
    <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">日時</th>
    <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">学籍番号</th>
    <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">生徒名</th>
    <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">担任Tutor</th>
    <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">継続月数</th>
    <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">達成条件</th>
    <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">確率</th>
  `;
  
  // Add consultation fields only for winners tab
  if (tab === 'winners') {
    headers += `
      <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">コンサル担当</th>
      <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">対応状況</th>
    `;
  }
  
  // Add consultation fields + completion date for completed tab
  if (tab === 'completed') {
    headers += `
      <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">コンサル担当</th>
      <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">対応状況</th>
      <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">実施日</th>
    `;
  }
  
  headers += `
    <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">Discord</th>
    <th class="px-3 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">Notion</th>
  `;
  
  tableHeader.innerHTML = headers;
  
  if (data.length === 0) {
    const emptyMessage = tab === 'winners' ? 'まだ当たり生徒はいません' :
                        tab === 'completed' ? 'まだ実施済みの生徒はいません' :
                        tab === 'losers' ? 'まだはずれ生徒はいません' :
                        'まだ未開封の生徒はいません';
    const colspan = tab === 'winners' ? 12 : tab === 'completed' ? 13 : 10;
    tableBody.innerHTML = `
      <tr>
        <td colspan="${colspan}" class="px-4 py-8 text-center text-gray-500">
          <i class="fas fa-inbox text-4xl mb-2"></i>
          <p>${emptyMessage}</p>
        </td>
      </tr>
    `;
    return;
  }

  tableBody.innerHTML = data.map(row => {
    const date = new Date(tab === 'unopened' ? row.notifiedAt : row.drawnAt);
    const dateStr = date.toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });

    // Achievement type label
    const achievementTypeLabel = {
      'initial_1': '条件①(80%)',
      'initial_2': '条件②(6連続)',
      'initial_3': '条件③(100%)',
      'reset_6': 'リセット後',
      'initial_80': '条件①(80%)',
      'continuous_6': '条件②(6連続)',
      'catch_up_100': '条件③(100%)'
    }[row.achievementType] || row.achievementType || '-';

    const rowClass = tab === 'winners' ? 'hover:bg-yellow-50' :
                     tab === 'losers' ? 'hover:bg-gray-50' :
                     'hover:bg-blue-50';

    let rowHtml = `
      <tr class="${rowClass}">
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">
          ${dateStr}
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm font-medium text-gray-900">
          ${row.studentId}
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-900">
          ${row.studentName}
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">
          ${getTutorDisplayName(row.homeroom_tutor) || '-'}
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center">
          <span class="inline-flex items-center px-2 py-1 text-xs font-semibold rounded-full bg-indigo-100 text-indigo-800">
            ${row.continuedMonths || 0}ヶ月
          </span>
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center">
          <span class="inline-flex items-center px-2 py-1 text-xs font-semibold rounded-full bg-blue-100 text-blue-800">
            ${achievementTypeLabel}
          </span>
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-sm text-center font-semibold text-purple-600">
          ${row.probability}%
        </td>
    `;
    
    // Add consultation fields only for winners tab
    if (tab === 'winners') {
      rowHtml += `
        <td class="px-4 py-3 whitespace-nowrap text-sm">
          <select 
            class="consultation-staff-select w-full px-2 py-1 text-sm border border-gray-300 rounded focus:ring-2 focus:ring-yellow-500 focus:border-transparent"
            data-id="${row.id}"
            onchange="updateWinnerField(${row.id}, 'consultationStaff', this.value)"
          >
            <option value="">選択してください</option>
            ${window.consultationStaffList ? window.consultationStaffList.map(staff => 
              `<option value="${staff}" ${row.consultationStaff === staff ? 'selected' : ''}>${staff}</option>`
            ).join('') : ''}
          </select>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm">
          <select 
            class="status-select w-full px-2 py-1 text-sm border border-gray-300 rounded focus:ring-2 focus:ring-yellow-500 focus:border-transparent ${row.status === '未連絡' ? 'font-bold text-red-600' : row.status === '連絡済み' ? 'font-bold text-orange-600' : ''}"
            data-id="${row.id}"
            onchange="updateWinnerField(${row.id}, 'status', this.value)"
          >
            <option value="未連絡" ${row.status === '未連絡' ? 'selected' : ''}>未連絡</option>
            <option value="連絡済み" ${row.status === '連絡済み' ? 'selected' : ''}>連絡済み</option>
            <option value="予約あり" ${row.status === '予約あり' ? 'selected' : ''}>予約あり</option>
            <option value="実施済み" ${row.status === '実施済み' ? 'selected' : ''}>実施済み</option>
          </select>
        </td>
      `;
    }
    
    // Add consultation fields + completion date for completed tab
    if (tab === 'completed') {
      // Format completed_at for datetime-local input (YYYY-MM-DDTHH:mm)
      let completedDateValue = '';
      if (row.completedAt) {
        const date = new Date(row.completedAt);
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        const hours = String(date.getHours()).padStart(2, '0');
        const minutes = String(date.getMinutes()).padStart(2, '0');
        completedDateValue = `${year}-${month}-${day}T${hours}:${minutes}`;
      }
      
      rowHtml += `
        <td class="px-4 py-3 whitespace-nowrap text-sm text-gray-600">
          ${row.consultationStaff || '-'}
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm">
          <span class="inline-flex items-center px-3 py-1 text-xs font-semibold rounded-full bg-green-100 text-green-800">
            <i class="fas fa-check-circle mr-1"></i>
            実施済み
          </span>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-sm">
          <input 
            type="datetime-local" 
            class="w-full px-2 py-1 text-sm border border-gray-300 rounded focus:ring-2 focus:ring-yellow-500 focus:border-transparent"
            value="${completedDateValue}"
            onchange="updateWinnerCompletedDate(${row.id}, this.value)"
            title="実施日時を手入力できます"
          />
        </td>
      `;
    }
    
    rowHtml += `
        <td class="px-3 py-3 whitespace-nowrap text-center">
          ${row.discordUrl ? `
            <a href="${row.discordUrl}" target="_blank" rel="noopener noreferrer" 
               class="inline-flex items-center px-3 py-1 bg-indigo-600 text-white text-xs font-semibold rounded hover:bg-indigo-700 transition">
              <i class="fab fa-discord mr-1"></i>Discord
            </a>
          ` : '<span class="text-gray-400 text-xs">-</span>'}
        </td>
        <td class="px-3 py-3 whitespace-nowrap text-center">
          ${row.notionUrl ? `
            <a href="${row.notionUrl}" target="_blank" rel="noopener noreferrer" 
               class="inline-flex items-center px-3 py-1 bg-gray-800 text-white text-xs font-semibold rounded hover:bg-gray-900 transition">
              <i class="fas fa-file-alt mr-1"></i>${row.customer_link_mode ? '顧客管理' : 'Notion'}
            </a>
          ` : '<span class="text-gray-400 text-xs">-</span>'}
        </td>
      </tr>
    `;
    
    return rowHtml;
  }).join('');
}

/**
 * Update winner consultation staff or status
 */
async function updateWinnerField(id, field, value) {
  try {
    const payload = {};
    payload[field] = value;
    
    const response = await axios.patch(`${API_BASE}/api/roulette/winners/${id}`, payload);
    
    if (response.data.success) {
      showNotification('更新しました', 'success');
      console.log(`[Roulette] Updated winner ${id} ${field}:`, value);
      
      // If status changed to '実施済み', reload the current tab to move the record
      if (field === 'status' && value === '実施済み') {
        console.log('[Roulette] Status changed to 実施済み, reloading tab...');
        setTimeout(() => {
          loadRouletteData(window.currentRouletteTab || 'winners');
        }, 500);
        return;
      }
      
      // Update select style if status changed (but not to 実施済み)
      if (field === 'status') {
        const selectElement = document.querySelector(`select.status-select[data-id="${id}"]`);
        if (selectElement) {
          // Remove all status color classes
          selectElement.classList.remove('font-bold', 'text-red-600', 'text-orange-600');
          
          // Add appropriate color class based on new value
          if (value === '未連絡') {
            selectElement.classList.add('font-bold', 'text-red-600');
          } else if (value === '連絡済み') {
            selectElement.classList.add('font-bold', 'text-orange-600');
          }
        }
      }
    } else {
      showNotification('更新に失敗しました', 'error');
      // Reload to revert changes
      loadRouletteData(window.currentRouletteTab || 'winners');
    }
  } catch (error) {
    console.error(`[Roulette] Error updating winner ${field}:`, error);
    showNotification('更新に失敗しました', 'error');
    // Reload to revert changes
    loadRouletteData(window.currentRouletteTab || 'winners');
  }
}

/**
 * Update winner completed date (for completed tab)
 */
async function updateWinnerCompletedDate(id, datetimeValue) {
  try {
    if (!datetimeValue) {
      showNotification('日時を入力してください', 'error');
      return;
    }
    
    // Convert datetime-local value to ISO string
    const completedAt = new Date(datetimeValue).toISOString();
    
    const response = await axios.patch(`${API_BASE}/api/roulette/winners/${id}`, {
      completedAt
    });
    
    if (response.data.success) {
      showNotification('実施日を更新しました', 'success');
      console.log(`[Roulette] Updated winner ${id} completed_at:`, completedAt);
    } else {
      showNotification('更新に失敗しました', 'error');
      // Reload to revert changes
      loadRouletteData('completed');
    }
  } catch (error) {
    console.error(`[Roulette] Error updating completed date:`, error);
    showNotification('更新に失敗しました', 'error');
    // Reload to revert changes
    loadRouletteData('completed');
  }
}

/**
 * Copy email template to clipboard
 */
async function copyEmailTemplate() {
  const templateText = `お世話になっております！
スタンプラリー特典の当選おめでとうございます🎉 

特典として「弊社事務所マネージャーによる1時間コンサル権」を贈呈します！

つきましては下記URLよりコンサルのご予約をお取りください！
URL：○○

今月の予約が難しい場合は来月でも問題ございません！
ただし、3か月が経過すると権利が消失してしまいますのでご注意ください！`;

  try {
    await navigator.clipboard.writeText(templateText);
    showNotification('テンプレートをコピーしました', 'success');
    console.log('[Template] Email template copied to clipboard');
  } catch (error) {
    console.error('[Template] Error copying to clipboard:', error);
    
    // Fallback: Create temporary textarea
    const textarea = document.createElement('textarea');
    textarea.value = templateText;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    
    try {
      document.execCommand('copy');
      showNotification('テンプレートをコピーしました', 'success');
      console.log('[Template] Email template copied using fallback method');
    } catch (fallbackError) {
      console.error('[Template] Fallback copy failed:', fallbackError);
      showNotification('コピーに失敗しました', 'error');
    }
    
    document.body.removeChild(textarea);
  }
}

/**
 * Apply filters and sort to roulette data
 */
function applyRouletteFilters() {
  if (!window.currentRouletteRawData || !window.currentRouletteTab) return;
  
  const tab = window.currentRouletteTab;
  let data = [...window.currentRouletteRawData];
  
  // Get filter values
  const statusFilter = document.getElementById('filter-status')?.value || '';
  const staffFilter = document.getElementById('filter-staff')?.value || '';
  const tutorFilter = document.getElementById('filter-tutor')?.value || '';
  const searchText = document.getElementById('search-student')?.value.toLowerCase().trim() || '';
  
  // Get sort values
  const sortField = document.getElementById('sort-field')?.value || 'drawnAt';
  const sortOrder = document.getElementById('sort-order')?.value || 'desc';
  
  // Apply filters
  data = data.filter(row => {
    // Status filter (winners only)
    if (tab === 'winners' && statusFilter) {
      if (row.status !== statusFilter) return false;
    }
    
    // Staff filter (winners only)
    if (tab === 'winners' && staffFilter) {
      if (staffFilter === '未割当') {
        if (row.consultationStaff) return false;
      } else {
        if (row.consultationStaff !== staffFilter) return false;
      }
    }
    
    // Tutor filter
    if (tutorFilter && row.homeroom_tutor !== tutorFilter) {
      return false;
    }
    
    // Search filter
    if (searchText) {
      const studentName = (row.studentName || '').toLowerCase();
      const studentId = (row.studentId || '').toLowerCase();
      if (!studentName.includes(searchText) && !studentId.includes(searchText)) {
        return false;
      }
    }
    
    return true;
  });
  
  // Apply sort
  data.sort((a, b) => {
    let aVal, bVal;
    
    switch (sortField) {
      case 'drawnAt':
        aVal = new Date(tab === 'unopened' ? a.notifiedAt : a.drawnAt);
        bVal = new Date(tab === 'unopened' ? b.notifiedAt : b.drawnAt);
        break;
      case 'studentName':
        aVal = a.studentName || '';
        bVal = b.studentName || '';
        break;
      case 'continuedMonths':
        aVal = a.continuedMonths || 0;
        bVal = b.continuedMonths || 0;
        break;
      case 'probability':
        aVal = a.probability || 0;
        bVal = b.probability || 0;
        break;
      case 'status':
        aVal = a.status || '';
        bVal = b.status || '';
        break;
      default:
        aVal = a[sortField];
        bVal = b[sortField];
    }
    
    if (sortOrder === 'asc') {
      return aVal > bVal ? 1 : aVal < bVal ? -1 : 0;
    } else {
      return aVal < bVal ? 1 : aVal > bVal ? -1 : 0;
    }
  });
  
  // Update filtered count
  document.getElementById('roulette-filtered-count').textContent = data.length;
  
  // Re-render table
  window.currentRouletteData = data;
  renderRouletteTable(tab, data);
  
  console.log(`[Roulette] Filtered: ${data.length} / ${window.currentRouletteRawData.length} records`);
}

/**
 * Reset all filters
 */
function resetRouletteFilters() {
  // Reset filter inputs
  const statusFilter = document.getElementById('filter-status');
  const staffFilter = document.getElementById('filter-staff');
  const tutorFilter = document.getElementById('filter-tutor');
  const searchInput = document.getElementById('search-student');
  const sortField = document.getElementById('sort-field');
  const sortOrder = document.getElementById('sort-order');
  
  if (statusFilter) statusFilter.value = '';
  if (staffFilter) staffFilter.value = '';
  if (tutorFilter) tutorFilter.value = '';
  if (searchInput) searchInput.value = '';
  if (sortField) sortField.value = 'drawnAt';
  if (sortOrder) sortOrder.value = 'desc';
  
  // Re-apply (which will show all data)
  applyRouletteFilters();
  
  showNotification('フィルターをリセットしました', 'info');
}

// ========== Red List ==========

/**
 * Load red list data for all students
 */
async function loadRedListData() {
  const state = beginRedListRead('table');
  if (!state || currentPage !== 'students') return;
  const cells = [...state.root.querySelectorAll('.red-list-loading')];
  if (!cells.length) return;
  const selected = [...getFilteredStudents()], ids = selected.map(row => row.student_id);
  const targets = cells.map(cell => [cell, cell.dataset.studentId]);
  const current = () => state.current() && (() => {
    const now = getFilteredStudents();
    return now.length === selected.length && now.every((row, i) => row === selected[i] && row.student_id === ids[i]);
  })() && targets.every(([cell, id]) => state.root.contains(cell) && cell.dataset.studentId === id);
  const clearCells = () => cells.forEach(cell => {
    if (state.root.contains(cell)) cell.innerHTML = '<span class="text-gray-400 text-xs">-</span>';
  });
  const options = { headers: { Authorization: `Bearer ${state.token}` } };
  try {
    const response = await axios.get(`${API_BASE}/api/red-list`, options);
    if (!current()) return;
    if (response.data.success) {
      let redLists = response.data.data;
      // Keep the existing manager-only automatic calculation; crew is read-only.
      if (redLists.length === 0 && ['admin', 'leader'].includes(state.role)) {
        await axios.post(`${API_BASE}/api/red-list/update`, {}, options);
        if (!current()) return;
        const retryResponse = await axios.get(`${API_BASE}/api/red-list`, options);
        if (!current()) return;
        if (!retryResponse.data.success) { clearCells(); return; }
        redLists = retryResponse.data.data;
      }
      targets.forEach(([cell, id]) => {
        const redList = redLists.find(row => row.student_id === id);
        if (redList) updateRedListDisplay(id, redList, cell);
      });
      cells.forEach(cell => {
        if (state.root.contains(cell) && !redLists.some(row => row.student_id === cell.dataset.studentId)) {
          cell.innerHTML = '<span class="text-gray-400 text-xs">-</span>';
        }
      });
    }
  } catch {
    if (!current()) return;
    console.error('[Red List] Data load failed');
    clearCells();
  }
}

/**
 * Update red list display for a student
 */
function updateRedListDisplay(studentId, redList, capturedCell) {
  const root = document.getElementById('content');
  const cell = capturedCell || (root && Array.from(root.querySelectorAll('.red-list-loading'))
    .find(node => node.dataset.studentId === String(studentId)));
  
  if (!cell || !root?.contains(cell) || cell.dataset.studentId !== String(studentId)) return;
  
  if (redList?.action_points) {
    studentActionPointDetails.set(cell, { studentId, result: redList.action_points, token: sessionToken, actorId: currentUser?.id, role: currentUser?.role });
    const style = actionPointStyle(redList.action_points);
    const result = redList.action_points;
    const label = result.ratio == null ? style.label : `${style.label} ${(result.ratio * 100).toFixed(1)}%（${result.total}Pt／評価済み${result.evaluated}項目）`;
    cell.innerHTML = `<button type="button" data-action-point-detail-open class="rounded p-2 text-xs text-left ${style.color}" aria-haspopup="dialog">${escapeHtml(label)} ▾</button>`;
    return;
  }
  if (redList && !redList.action_points && redList.total_score == null) { cell.innerHTML = '<span class="text-gray-400 text-xs">未評価</span>'; return; }
  if (!redList || redList.total_score === 0) {
    cell.innerHTML = '<span class="text-gray-400 text-xs">-</span>';
    return;
  }
  
  // Determine color based on rank
  let bgColor = 'bg-gray-100';
  let textColor = 'text-gray-600';
  let rankText = '-';
  
  if (redList.rank === 'high') {
    bgColor = 'bg-red-100';
    textColor = 'text-red-700';
    rankText = 'HIGH';
  } else if (redList.rank === 'middle') {
    bgColor = 'bg-orange-100';
    textColor = 'text-orange-700';
    rankText = 'MID';
  } else if (redList.rank === 'low') {
    bgColor = 'bg-yellow-100';
    textColor = 'text-yellow-700';
    rankText = 'LOW';
  }

  // EXバッジ（バッジ上部に重ねて表示）
  const exBadge = redList.ex_rank
    ? '<span class="text-xs px-1 rounded bg-purple-600 text-white font-black block text-center leading-tight">EX</span>'
    : '';
  
  // Build breakdown tooltip
  const breakdown = [
    { label: '満足度', score: redList.satisfaction_score, max: 4, icon: '😊' },
    { label: '欠席', score: redList.absence_score, max: 3, icon: '❌' },
    { label: 'アンケート', score: redList.survey_score, max: 1, icon: '📝' },
    { label: 'リスケ', score: redList.reschedule_score, max: 1, icon: '📅' },
    { label: '予約不足', score: redList.reservation_score, max: 1, icon: '📌' }
  ];
  
  const tooltipContent = breakdown
    .map(item => {
      const hasScore = item.score > 0;
      const scoreColor = hasScore ? 'text-red-600' : 'text-gray-400';
      return `<div class="flex justify-between items-center py-0.5">
        <span class="text-xs">${item.icon} ${item.label}</span>
        <span class="text-xs font-bold ${scoreColor}">${item.score}/${item.max}点</span>
      </div>`;
    })
    .join('');
  
  cell.innerHTML = `
    <div class="relative inline-flex flex-col items-center cursor-pointer red-list-item group">
      <span class="text-xs font-bold ${textColor}">${redList.total_score}点</span>
      ${exBadge}
      <span class="text-xs px-1 rounded ${bgColor} ${textColor} font-semibold">${rankText}</span>
      
      <!-- Tooltip -->
      <div class="absolute bottom-full mb-2 left-1/2 transform -translate-x-1/2 hidden group-hover:block z-50 w-48">
        <div class="bg-gray-900 text-white rounded-lg shadow-lg p-3">
          <div class="text-xs font-bold mb-2 border-b border-gray-700 pb-1">
            📊 アクションポイント内訳
          </div>
          ${tooltipContent}
          <div class="border-t border-gray-700 mt-2 pt-2 flex justify-between items-center">
            <span class="text-xs font-bold">合計</span>
            <span class="text-xs font-bold text-yellow-400">${redList.total_score}/10点</span>
          </div>
        </div>
        <!-- Arrow -->
        <div class="absolute top-full left-1/2 transform -translate-x-1/2 w-0 h-0 border-l-4 border-r-4 border-t-4 border-transparent border-t-gray-900"></div>
      </div>
    </div>
  `;
}

/**
 * Update red list for all students (admin action)
 */
async function updateAllRedLists() {
  if (!confirm('全生徒のアクションポイントを更新しますか？')) {
    return;
  }
  
  try {
    showNotification('アクションポイント更新中...', 'info');
    
    const response = await axios.post(`${API_BASE}/api/red-list/update`, {});
    
    if (response.data.success) {
      showNotification(response.data.data.running ? '評価を開始しました。完了後に再表示してください。' : `アクションポイント更新完了: ${response.data.data.updated}件`, 'success');
      await loadRedListData();
    }
  } catch (error) {
    console.error('[Red List] Error updating red lists:', error);
    showNotification('アクションポイント更新に失敗しました', 'error');
  }
}

// Read generations are separate for each panel/month so unrelated reads can finish independently.
const redListReadStates = new Map();
function beginRedListRead(key, targetIds = []) {
  const root = document.getElementById('content');
  const targets = targetIds.map(id => [id, document.getElementById(id)]);
  const state = { root, token: sessionToken, userId: currentUser?.id, role: currentUser?.role, page: currentPage };
  redListReadStates.set(key, state);
  if (!root || !state.token || !currentUser || !['admin', 'leader', 'crew'].includes(state.role) || targets.some(([, target]) => !target)) return null;
  state.current = () => redListReadStates.get(key) === state && sessionToken === state.token &&
    currentUser?.id === state.userId && currentUser?.role === state.role && currentPage === state.page &&
    document.getElementById('content') === root && targets.every(([id, target]) => document.getElementById(id) === target);
  return state;
}

// Red List Page
let currentRedListTab = 'current';
let currentRedListData = [];
let historyRedListData = [];
let redListMessages = [];       // 送信メッセージテンプレート
let redListDiscordLogs = {};    // { studentId_yearMonth: [log, ...] }
let redListSenders = [];        // 送信者マスタ

async function renderRedListPage() {
  clearAllRedListAuthenticatedImages();
  const content = document.getElementById('content');
  
  content.innerHTML = `
    <!-- Header with Update Button -->
    <div class="flex justify-between items-center mb-6">
      <h2 class="text-2xl font-bold text-gray-800">
        <i class="fas fa-exclamation-triangle text-red-600 mr-2"></i>
        アクションポイント
      </h2>
      <div class="flex gap-2">
        <button onclick="exportRedListCsv()"
                class="bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-lg transition duration-200 shadow-md">
          <i class="fas fa-file-csv mr-2"></i>CSV出力
        </button>
        <button id="action-point-update-button" onclick="updateRedListData()"
                class="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded-lg transition duration-200 shadow-md">
          <i class="fas fa-sync-alt mr-2"></i>データ更新
        </button>
      </div>
    </div>

    <div id="action-point-job-status" class="text-sm text-gray-600 mb-4">全項目各1Pt。評価済み項目に対して60%以上：レッド／30%以上：イエロー／30%未満：グリーン。未取得・対象外は分母から除外。各生徒の詳細から基準・根拠を確認できます。</div>
    <div class="bg-white rounded-lg shadow p-4 mb-4 flex flex-wrap gap-4">
      <label class="text-sm text-gray-700">ステータス
        <select id="action-point-status-filter" data-action-point-filter class="block border rounded px-3 py-2 mt-1">
          <option value="アクティブ" selected>アクティブ</option><option value="all">すべて</option>
        </select>
      </label>
      <label class="text-sm text-gray-700">契約プラン
        <select id="action-point-plan-filter" data-action-point-filter class="block border rounded px-3 py-2 mt-1">
          <option value="non-lifetime" selected>永久会員以外</option><option value="all">すべて</option>
        </select>
      </label>
      <p class="text-xs text-gray-500 self-end">ステータス・契約プランは現在の登録情報で絞り込みます。評価対象はアクティブの生徒様です。</p>
    </div>
    <!-- Tabs -->
    <div class="bg-white rounded-lg shadow-md mb-6">
      <div class="border-b border-gray-200">
        <nav class="flex -mb-px">
          <button data-red-list-read-action="tab" data-red-list-tab="current" id="redlist-tab-current"
                  class="py-4 px-6 text-sm font-medium border-b-2 border-blue-600 text-blue-600">
            <i class="fas fa-calendar-day"></i> 今月のアクションポイント
          </button>
          <button data-red-list-read-action="tab" data-red-list-tab="history" id="redlist-tab-history"
                  class="py-4 px-6 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
            <i class="fas fa-history"></i> 過去のアクションポイント
          </button>
          <button data-red-list-read-action="tab" data-red-list-tab="messages" id="redlist-tab-messages"
                  class="py-4 px-6 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
            <i class="fab fa-discord"></i> 送信メッセージ管理
          </button>
          <button data-red-list-read-action="tab" data-red-list-tab="senders" id="redlist-tab-senders"
                  class="py-4 px-6 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300">
            <i class="fas fa-user-tie"></i> 送信者管理
          </button>
        </nav>
      </div>
    </div>

    <!-- Stats Summary -->
    <div class="grid grid-cols-1 md:grid-cols-5 gap-4 mb-6">
      <div class="bg-white rounded-lg shadow-md p-4">
        <div class="flex items-center">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-purple-100 rounded-lg flex items-center justify-center">
              <span class="text-purple-700 text-sm font-black">EX</span>
            </div>
          </div>
          <div class="ml-4">
            <p class="text-sm font-medium text-gray-600">判定不可・旧方式</p>
            <p class="text-2xl font-bold text-purple-700" id="redlist-count-ex">0</p>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-lg shadow-md p-4">
        <div class="flex items-center">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-red-100 rounded-lg flex items-center justify-center">
              <i class="fas fa-fire text-red-600 text-xl"></i>
            </div>
          </div>
          <div class="ml-4">
            <p class="text-sm font-medium text-gray-600">レッド（60%以上）</p>
            <p class="text-2xl font-bold text-red-600" id="redlist-count-high">0</p>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-lg shadow-md p-4">
        <div class="flex items-center">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-yellow-100 rounded-lg flex items-center justify-center">
              <i class="fas fa-exclamation-circle text-yellow-600 text-xl"></i>
            </div>
          </div>
          <div class="ml-4">
            <p class="text-sm font-medium text-gray-600">イエロー（30%以上）</p>
            <p class="text-2xl font-bold text-yellow-600" id="redlist-count-middle">0</p>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-lg shadow-md p-4">
        <div class="flex items-center">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-green-100 rounded-lg flex items-center justify-center">
              <i class="fas fa-check-circle text-green-600 text-xl"></i>
            </div>
          </div>
          <div class="ml-4">
            <p class="text-sm font-medium text-gray-600">グリーン（30%未満）</p>
            <p class="text-2xl font-bold text-green-600" id="redlist-count-low">0</p>
          </div>
        </div>
      </div>
      <div class="bg-white rounded-lg shadow-md p-4">
        <div class="flex items-center">
          <div class="flex-shrink-0">
            <div class="w-12 h-12 bg-green-100 rounded-lg flex items-center justify-center">
              <i class="fas fa-check-circle text-green-600 text-xl"></i>
            </div>
          </div>
          <div class="ml-4">
            <p class="text-sm font-medium text-gray-600">対応済み</p>
            <p class="text-2xl font-bold text-green-600" id="redlist-count-resolved">0</p>
          </div>
        </div>
      </div>
    </div>

    <!-- Current Month List -->
    <div id="redlist-current-list" class="bg-white rounded-lg shadow-md">
      <div class="p-6">
        <div id="redlist-current-loading" class="text-center py-8">
          <i class="fas fa-spinner fa-spin text-3xl text-gray-400"></i>
          <p class="text-gray-500 mt-2">読み込み中...</p>
        </div>
        <div id="redlist-current-content" class="hidden"></div>
      </div>
    </div>

    <!-- History List -->
    <div id="redlist-history-list" class="bg-white rounded-lg shadow-md hidden">
      <div class="p-6">
        <div class="mb-4">
          <label class="block text-sm font-medium text-gray-700 mb-2">対象月</label>
          <input type="month" id="redlist-history-month" data-red-list-history-month class="border border-gray-300 rounded-lg px-4 py-2 w-64" aria-label="アクションポイントの対象年月">
        </div>
        <div id="redlist-history-loading" class="text-center py-8 hidden">
          <i class="fas fa-spinner fa-spin text-3xl text-gray-400"></i>
          <p class="text-gray-500 mt-2">読み込み中...</p>
        </div>
        <div id="redlist-history-content"></div>
      </div>
    </div>

    <!-- Senders Management Panel -->
    <div id="redlist-senders-panel" class="hidden">
      <div class="bg-white rounded-lg shadow-md mb-4">
        <div class="p-6">
          <div class="flex justify-between items-center mb-4">
            <h3 class="text-lg font-semibold text-gray-800">
              <i class="fas fa-user-tie text-indigo-500 mr-2"></i>送信者管理
            </h3>
            <button data-red-prepare-action="sender-new"
                    class="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm transition">
              <i class="fas fa-plus mr-1"></i>新規追加
            </button>
          </div>
          <div id="redlist-senders-loading" class="text-center py-8 hidden">
            <i class="fas fa-spinner fa-spin text-3xl text-gray-400"></i>
            <p class="text-gray-500 mt-2">読み込み中...</p>
          </div>
          <div id="redlist-senders-content"></div>
        </div>
      </div>
    </div>

    <!-- Messages Management Panel -->
    <div id="redlist-messages-panel" class="hidden">
      <!-- Message Template List -->
      <div class="bg-white rounded-lg shadow-md mb-4">
        <div class="p-6">
          <div class="flex justify-between items-center mb-4">
            <h3 class="text-lg font-semibold text-gray-800">
              <i class="fab fa-discord text-indigo-500 mr-2"></i>送信メッセージテンプレート
            </h3>
            <button data-red-prepare-action="message-new"
                    class="bg-indigo-600 hover:bg-indigo-700 text-white px-4 py-2 rounded-lg text-sm transition">
              <i class="fas fa-plus mr-1"></i>新規作成
            </button>
          </div>
          <div id="redlist-messages-loading" class="text-center py-8 hidden">
            <i class="fas fa-spinner fa-spin text-3xl text-gray-400"></i>
            <p class="text-gray-500 mt-2">読み込み中...</p>
          </div>
          <div id="redlist-messages-content"></div>
        </div>
      </div>
    </div>

    <!-- Discord Send Modal -->
    <div id="redlist-discord-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center">
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-xl mx-4 max-h-screen overflow-y-auto">
        <div class="flex justify-between items-center p-6 border-b">
          <h3 class="text-lg font-semibold text-gray-800">
            <i class="fab fa-discord text-indigo-500 mr-2"></i>Discord 送信
          </h3>
          <button onclick="closeRedListDiscordModal()" class="text-gray-400 hover:text-gray-600">
            <i class="fas fa-times text-xl"></i>
          </button>
        </div>
        <div class="p-6 space-y-4">
          <p class="text-sm text-gray-600">
            送信先: <span id="redlist-discord-modal-student" class="font-semibold text-gray-900"></span>
          </p>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">テンプレートを選択</label>
            <select id="redlist-discord-modal-select"
                    onchange="onRedListMessageSelectChange()"
                    class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
              <option value="">テンプレートを選択...</option>
            </select>
          </div>
          <!-- テンプレート添付画像プレビュー -->
          <div id="redlist-discord-modal-img-wrap" class="hidden">
            <p class="text-xs font-medium text-gray-600 mb-1"><i class="fas fa-image mr-1 text-indigo-400"></i>添付画像</p>
            <img id="redlist-discord-modal-img" src="" alt="添付画像"
                 class="max-h-40 rounded-lg border border-gray-200 object-contain">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">送信メッセージ</label>
            <textarea id="redlist-discord-modal-content"
                      rows="6"
                      placeholder="送信するメッセージを入力してください..."
                      class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 resize-y"></textarea>
            <!-- Markdown ヒント -->
            <div class="mt-2 p-2 bg-gray-50 rounded-lg border border-gray-200 text-xs text-gray-500 space-y-0.5">
              <p class="font-medium text-gray-600 mb-1">Discord Markdown 記法</p>
              <p><code class="bg-gray-200 px-1 rounded"># 見出し1</code>　<code class="bg-gray-200 px-1 rounded">## 見出し2</code>　<code class="bg-gray-200 px-1 rounded">### 見出し3</code></p>
              <p><code class="bg-gray-200 px-1 rounded">**太字**</code>　<code class="bg-gray-200 px-1 rounded">*斜体*</code>　<code class="bg-gray-200 px-1 rounded">__下線__</code>　<code class="bg-gray-200 px-1 rounded">~~打消し~~</code></p>
              <p><code class="bg-gray-200 px-1 rounded">> 引用</code>　<code class="bg-gray-200 px-1 rounded">- リスト</code>　<code class="bg-gray-200 px-1 rounded">\`コード\`</code></p>
              <p class="text-indigo-500"><i class="fas fa-user-tag mr-1"></i><code class="bg-indigo-50 px-1 rounded">〇〇</code> と書くと生徒様の名前に自動置換されます</p>
            </div>
          </div>
          <!-- 送信者選択 -->
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              <i class="fas fa-user-tie mr-1 text-indigo-400"></i>送信者を選択（任意）
            </label>
            <select id="redlist-discord-sender-select"
                    onchange="onRedListSenderSelectChange()"
                    class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
              <option value="">送信者を選択しない</option>
            </select>
            <!-- 予約URLプレビュー -->
            <div id="redlist-discord-booking-url-wrap" class="hidden mt-2 p-2 bg-indigo-50 border border-indigo-200 rounded-lg text-xs text-indigo-700">
              <i class="fas fa-calendar-check mr-1"></i>予約URL:
              <span id="redlist-discord-booking-url-preview" class="break-all font-mono"></span>
              <p class="text-gray-500 mt-1">※ メッセージ末尾に自動的に追加されます</p>
            </div>
          </div>
          <p class="text-xs text-gray-400">※ 生徒様の Discord ID が設定されている場合はメンションが自動付与されます</p>
        </div>
        <div class="flex justify-end space-x-3 p-6 border-t bg-gray-50 rounded-b-xl">
          <button onclick="closeRedListDiscordModal()" 
                  class="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
            キャンセル
          </button>
          <button onclick="sendRedListDiscordMessage()" id="redlist-discord-send-btn"
                  class="px-6 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition">
            <i class="fab fa-discord mr-1"></i>送信
          </button>
        </div>
      </div>
    </div>

    <!-- Message Template Edit Modal -->
    <div id="redlist-msg-edit-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center">
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-xl mx-4 max-h-screen overflow-y-auto">
        <div class="flex justify-between items-center p-6 border-b">
          <h3 class="text-lg font-semibold text-gray-800" id="redlist-msg-edit-title">メッセージ作成</h3>
          <button data-red-prepare-action="message-close" class="text-gray-400 hover:text-gray-600">
            <i class="fas fa-times text-xl"></i>
          </button>
        </div>
        <div class="p-6 space-y-4">
          <input type="hidden" id="redlist-msg-edit-id" value="">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">タイトル（管理用）</label>
            <input id="redlist-msg-edit-name" type="text" placeholder="例: 欠席が多い生徒向け" 
                   class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">メッセージ本文</label>
            <textarea id="redlist-msg-edit-content" rows="8"
                      placeholder="送信するメッセージ本文を入力...\n\n〇〇様 と書くと送信時に生徒様の名前に置換されます"
                      class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 resize-y"></textarea>
            <!-- Markdown ヒント -->
            <div class="mt-2 p-2 bg-gray-50 rounded-lg border border-gray-200 text-xs text-gray-500 space-y-0.5">
              <p class="font-medium text-gray-600 mb-1">Discord Markdown 記法</p>
              <p><code class="bg-gray-200 px-1 rounded"># 見出し1</code>　<code class="bg-gray-200 px-1 rounded">## 見出し2</code>　<code class="bg-gray-200 px-1 rounded">### 見出し3</code></p>
              <p><code class="bg-gray-200 px-1 rounded">**太字**</code>　<code class="bg-gray-200 px-1 rounded">*斜体*</code>　<code class="bg-gray-200 px-1 rounded">__下線__</code>　<code class="bg-gray-200 px-1 rounded">~~打消し~~</code></p>
              <p><code class="bg-gray-200 px-1 rounded">> 引用</code>　<code class="bg-gray-200 px-1 rounded">- リスト</code>　<code class="bg-gray-200 px-1 rounded">\`コード\`</code></p>
              <p class="text-indigo-500"><i class="fas fa-user-tag mr-1"></i><code class="bg-indigo-50 px-1 rounded">〇〇</code> と書くと送信時に生徒様の名前に自動置換されます</p>
            </div>
          </div>
          <!-- 画像添付 -->
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">
              <i class="fas fa-image mr-1 text-indigo-400"></i>添付画像（JPEG / PNG）
            </label>
            <!-- 既存画像プレビュー -->
            <div id="redlist-msg-edit-img-current" class="hidden mb-2">
              <p class="text-xs text-gray-500 mb-1">現在の画像:</p>
              <div class="flex items-center space-x-3">
                <img id="redlist-msg-edit-img-preview" src="" alt="現在の画像"
                     class="max-h-32 rounded-lg border border-gray-200 object-contain">
                <button type="button" data-red-prepare-action="image-remove"
                        class="text-xs text-red-500 hover:text-red-700 border border-red-200 rounded px-2 py-1 hover:bg-red-50">
                  <i class="fas fa-trash mr-1"></i>削除
                </button>
              </div>
            </div>
            <!-- 新規画像選択 -->
            <input type="file" id="redlist-msg-edit-image" accept="image/jpeg,image/png"
                   data-red-prepare-image
                   class="block w-full text-sm text-gray-500 file:mr-3 file:py-1.5 file:px-3 file:rounded file:border-0 file:text-sm file:font-medium file:bg-indigo-50 file:text-indigo-700 hover:file:bg-indigo-100">
            <!-- 新規画像プレビュー -->
            <div id="redlist-msg-edit-img-new-wrap" class="hidden mt-2">
              <img id="redlist-msg-edit-img-new" src="" alt="新しい画像"
                   class="max-h-32 rounded-lg border border-gray-200 object-contain">
            </div>
            <p class="text-xs text-gray-400 mt-1">最大サイズ: 8MB。Discord に画像として添付されます。</p>
            <input type="hidden" id="redlist-msg-edit-remove-image" value="false">
          </div>
        </div>
        <div class="flex justify-end space-x-3 p-6 border-t bg-gray-50 rounded-b-xl">
          <button data-red-prepare-action="message-close"
                  class="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
            キャンセル
          </button>
          <button data-red-save-action="message"
                  class="px-6 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition">
            <i class="fas fa-save mr-1"></i>保存
          </button>
        </div>
      </div>
    </div>

    <!-- Test Send Modal -->
    <div id="redlist-test-send-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center">
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-lg mx-4">
        <div class="flex justify-between items-center p-6 border-b">
          <h3 class="text-lg font-semibold text-gray-800">
            <i class="fas fa-flask text-green-500 mr-2"></i>テスト送信
          </h3>
          <button data-red-test-action="close" class="text-gray-400 hover:text-gray-600">
            <i class="fas fa-times text-xl"></i>
          </button>
        </div>
        <div class="p-6 space-y-4">
          <div class="bg-green-50 border border-green-200 rounded-lg p-3 text-sm text-green-800">
            <p class="font-semibold mb-1"><i class="fas fa-info-circle mr-1"></i>テスト送信について</p>
            <p>以下の固定チャンネルへメッセージを送信します。<code class="bg-green-100 px-1 rounded">〇〇</code> は「テスト生徒」に置換されます。</p>
          </div>
          <div class="bg-gray-50 rounded-lg border border-gray-200 p-3 text-xs space-y-1">
            <p class="text-gray-500"><span class="font-medium text-gray-700">送信先チャンネル:</span></p>
            <p class="text-gray-600 break-all font-mono">https://discord.com/channels/1176426605309083678/1293539258069417994</p>
            <p class="text-gray-500 mt-1"><span class="font-medium text-gray-700">メンション先 ユーザーID:</span> <span class="font-mono">766666980086120470</span></p>
          </div>
          <div>
            <p class="text-sm text-gray-700">テンプレート: <span id="redlist-test-send-title" class="font-semibold text-gray-900"></span></p>
          </div>
          <!-- 送信者選択 -->
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">
              <i class="fas fa-user-tie mr-1 text-indigo-400"></i>送信者を選択（任意）
            </label>
            <select id="redlist-test-send-sender-select"
                    data-red-test-sender
                    class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
              <option value="">送信者を選択しない</option>
            </select>
            <div id="redlist-test-send-booking-url-wrap" class="hidden mt-2 p-2 bg-indigo-50 border border-indigo-200 rounded-lg text-xs text-indigo-700">
              <i class="fas fa-calendar-check mr-1"></i>予約URL:
              <span id="redlist-test-send-booking-url-preview" class="break-all font-mono"></span>
              <p class="text-gray-500 mt-1">※ メッセージ末尾に自動的に追加されます</p>
            </div>
          </div>
          <input type="hidden" id="redlist-test-send-message-id" value="">
        </div>
        <div class="flex justify-end space-x-3 p-6 border-t bg-gray-50 rounded-b-xl">
          <button data-red-test-action="close"
                  class="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
            キャンセル
          </button>
          <button onclick="executeRedListTestSend()" id="redlist-test-send-btn"
                  class="px-6 py-2 text-sm font-semibold text-white bg-green-600 hover:bg-green-700 rounded-lg transition">
            <i class="fas fa-paper-plane mr-1"></i>テスト送信
          </button>
        </div>
      </div>
    </div>

    <!-- EX理由入力モーダル -->
    <div id="ex-reason-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center">
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-md mx-4">
        <div class="flex justify-between items-center p-6 border-b">
          <h3 class="text-lg font-semibold text-gray-800">
            <span class="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-purple-600 text-white font-black text-sm mr-2">EX</span>
            EXランク手動設定
          </h3>
          <button onclick="closeExReasonModal()" class="text-gray-400 hover:text-gray-600">
            <i class="fas fa-times text-xl"></i>
          </button>
        </div>
        <div class="p-6 space-y-4">
          <div class="bg-purple-50 border border-purple-200 rounded-lg p-3 text-sm text-purple-800">
            <i class="fas fa-info-circle mr-1"></i>
            EXランクに設定する理由を入力してください（任意）
          </div>
          <input type="hidden" id="ex-reason-student-id" value="">
          <input type="hidden" id="ex-reason-year-month" value="">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">設定理由</label>
            <textarea id="ex-reason-input"
                      rows="4"
                      placeholder="例: 3ヶ月連続で出席率50%以下、保護者からクレームあり"
                      class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-purple-500 resize-none"></textarea>
          </div>
        </div>
        <div class="flex justify-end space-x-3 p-6 border-t bg-gray-50 rounded-b-xl">
          <button onclick="closeExReasonModal()"
                  class="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
            キャンセル
          </button>
          <button onclick="confirmExRank()"
                  class="px-6 py-2 text-sm font-semibold text-white bg-purple-600 hover:bg-purple-700 rounded-lg transition">
            <span class="font-black">EX</span> 設定する
          </button>
        </div>
      </div>
    </div>

    <!-- Sender Edit Modal -->
    <div id="redlist-sender-edit-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center">
      <div class="bg-white rounded-xl shadow-2xl w-full max-w-md mx-4">
        <div class="flex justify-between items-center p-6 border-b">
          <h3 class="text-lg font-semibold text-gray-800" id="redlist-sender-edit-title">送信者追加</h3>
          <button data-red-prepare-action="sender-close" class="text-gray-400 hover:text-gray-600">
            <i class="fas fa-times text-xl"></i>
          </button>
        </div>
        <div class="p-6 space-y-4">
          <input type="hidden" id="redlist-sender-edit-id" value="">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">送信者名</label>
            <input id="redlist-sender-edit-name" type="text" placeholder="例: 山田 太郎"
                   class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">予約URL</label>
            <input id="redlist-sender-edit-url" type="url" placeholder="https://..."
                   class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500">
            <p class="text-xs text-gray-400 mt-1">Discord送信時にメッセージ末尾へ自動追加されます</p>
          </div>
        </div>
        <div class="flex justify-end space-x-3 p-6 border-t bg-gray-50 rounded-b-xl">
          <button data-red-prepare-action="sender-close"
                  class="px-4 py-2 text-sm text-gray-700 bg-white border border-gray-300 rounded-lg hover:bg-gray-50">
            キャンセル
          </button>
          <button data-red-save-action="sender"
                  class="px-6 py-2 text-sm font-semibold text-white bg-indigo-600 hover:bg-indigo-700 rounded-lg transition">
            <i class="fas fa-save mr-1"></i>保存
          </button>
        </div>
      </div>
    </div>
  `;
  
  // Populate history months
  populateRedListHistoryMonths();
  
  // Load current data
  await loadRedListCurrentData();
}

function switchRedListTab(tab) {
  currentRedListTab = tab;

  const tabDefs = [
    { id: 'current',  elId: 'redlist-tab-current' },
    { id: 'history',  elId: 'redlist-tab-history' },
    { id: 'messages', elId: 'redlist-tab-messages' },
    { id: 'senders',  elId: 'redlist-tab-senders'  }
  ];
  const activeClass   = 'py-4 px-6 text-sm font-medium border-b-2 border-blue-600 text-blue-600';
  const inactiveClass = 'py-4 px-6 text-sm font-medium border-b-2 border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300';

  tabDefs.forEach(t => {
    const el = document.getElementById(t.elId);
    if (el) el.className = tab === t.id ? activeClass : inactiveClass;
  });

  // Show/hide panels
  document.getElementById('redlist-current-list').classList.toggle('hidden',   tab !== 'current');
  document.getElementById('redlist-history-list').classList.toggle('hidden',   tab !== 'history');
  document.getElementById('redlist-messages-panel').classList.toggle('hidden', tab !== 'messages');
  document.getElementById('redlist-senders-panel').classList.toggle('hidden',  tab !== 'senders');

  // 集計パートは current / history のみ更新
  if (tab !== 'messages' && tab !== 'senders') updateRedListStats();

  // 各管理タブを初めて開いたときにデータ取得
  if (tab === 'messages' && redListMessages.length === 0) {
    loadRedListMessages();
  }
  if (tab === 'senders' && redListSenders.length === 0) {
    loadRedListSenders();
  }
}

async function loadRedListCurrentData() {
  const state = beginRedListRead('current', ['redlist-current-loading', 'redlist-current-content']);
  if (!state || currentPage !== 'red-list') return;
  const loading = document.getElementById('redlist-current-loading');
  const content = document.getElementById('redlist-current-content');
  try {
    loading.classList.remove('hidden');
    content.classList.add('hidden');
    const ym = getCurrentYearMonthStr();
    const [response] = await Promise.all([
      axios.get(`${API_BASE}/api/red-list`, { headers: { Authorization: `Bearer ${state.token}` } }),
      fetchRedListDiscordLogs(ym, state)
    ]);
    if (!state.current()) return;
    if (response.data.success) {
      const jobNotice = document.getElementById('action-point-job-status');
      if (jobNotice) jobNotice.textContent = '全項目各1Pt。60%以上レッド／30%以上イエロー／30%未満グリーン。未取得・対象外は分母から除外。' +
        (response.data.evaluation_job?.running ? ` 評価中：${response.data.evaluation_job?.progress?.processed ?? 0}/${response.data.evaluation_job?.progress?.total ?? '－'}名・${response.data.evaluation_job?.progress?.stage || '開始準備'}。完了まで自動で再取得します。` : response.data.evaluation_job?.result?.failed ? ' 評価に失敗しました。再実行してください。' : response.data.evaluation_job?.result?.errors ? ' 一部の生徒の評価に失敗しました。再実行してください。' : '');
      if (response.data.evaluation_job?.running) setTimeout(() => { if (state.current()) loadRedListCurrentData(); }, 10000);
      currentRedListData = response.data.data.filter(item =>
        item.action_points || item.rank === 'high' || item.rank === 'middle' || item.rank === 'low' || item.ex_rank === true
      );
      renderRedListCurrentList();
      updateRedListStats();
    }
  } catch {
    if (!state.current()) return;
    console.error('Red list data load failed');
    content.innerHTML = '<div class="text-center py-8 text-red-600">データの読み込みに失敗しました</div>';
  } finally {
    if (state.current()) {
      loading.classList.add('hidden');
      content.classList.remove('hidden');
    }
  }
}

async function updateRedListData() {
  const button = document.getElementById('action-point-update-button');
  const root = document.getElementById('content');
  const token = sessionToken;
  const active = () => currentPage === 'red-list' && sessionToken === token && document.getElementById('content') === root && root?.contains(button);
  if (!button || !active() || button.disabled) return;
  const originalHTML = button.innerHTML;
  button.disabled = true;
  button.textContent = '評価開始中...';
  try {
    const response = await axios.post(`${API_BASE}/api/red-list/update`, {}, { headers: { Authorization: `Bearer ${token}` } });
    if (!active()) return;
    if (response.data.success) {
      await loadRedListCurrentData();
      if (active()) showNotification(response.data.data.running ? '評価を開始しました。処理中も他の画面を利用できます。' : 'アクションポイントを更新しました', 'success');
    }
  } catch {
    if (active()) showNotification('アクションポイントの更新に失敗しました', 'error');
  } finally {
    if (active()) { button.disabled = false; button.innerHTML = originalHTML; }
  }
}

function renderRedListCurrentList() {
  const container = document.getElementById('redlist-current-content');
  
  populateActionPointFilters();
  const visibleData = getFilteredActionPointData(currentRedListData);
  if (visibleData.length === 0) {
    container.innerHTML = `
      <div class="text-center py-12">
        <i class="fas fa-check-circle text-6xl text-green-400 mb-4"></i>
        <p class="text-xl font-medium text-gray-600">該当する生徒はいません</p>
        <p class="text-sm text-gray-500 mt-2">絞り込み条件に該当する生徒がいません</p>
      </div>
    `;
    return;
  }
  
  // Sort by total_score desc
  visibleData.sort((a, b) => (b.action_points?.ratio ?? -1) - (a.action_points?.ratio ?? -1) || b.total_score - a.total_score);
  
  container.innerHTML = visibleData.map(item => renderRedListStudentCard(item, false)).join('');
}

function renderRedListStudentCard(item, isHistory) {
  const attribute = value => escapeHtml(String(value ?? '')).replace(/"/g, '&quot;');
  const safeLink = value => {
    try { const url = new URL(String(value)); return ['https:', 'http:'].includes(url.protocol) ? attribute(url.href) : '#'; } catch { return '#'; }
  };
  const cardData = `data-red-list-student-id="${attribute(item.student_id)}" data-red-list-year-month="${attribute(item.year_month)}"`;
  const student = students.find(s => s.student_id === item.student_id);
  const studentName = item.snapshot_saved_at ? item.student_name || '不明' : student ? student.name : item.student_name || '不明';
  const tutorName = item.snapshot_saved_at ? item.homeroom_tutor || '-' : student ? getTutorDisplayName(student.homeroom_tutor) : '-';
  
  const notionUrl = safeLink(cachedNotionUrls[item.student_id] || student?.notion_url || '#');
  const discordUrl = safeLink(student?.discord_url || '#');
  const youtubeId = student?.youtube_channel_id || '';
  const xId = student?.x_account_id || '';

  // 継続月数（休会期間差し引き）
  const suspensionMonths = student?.suspension_months || 0;
  const continuedMonths = student?.lesson_start_date
    ? calculateContinuedMonths(student.lesson_start_date, suspensionMonths)
    : null;
  
  let rankColor = 'bg-gray-100 text-gray-700';
  let rankText = '-';
  
  if (item.rank === 'high' || item.final_rank === 'high') {
    rankColor = 'bg-red-100 text-red-700';
    rankText = 'HIGH';
  } else if (item.rank === 'middle' || item.final_rank === 'middle') {
    rankColor = 'bg-orange-100 text-orange-700';
    rankText = 'MID';
  } else if (item.rank === 'low' || item.final_rank === 'low') {
    rankColor = 'bg-yellow-100 text-yellow-700';
    rankText = 'LOW';
  }

  if (item.action_points) {
    const style = actionPointStyle(item.action_points);
    rankColor = style.color; rankText = style.label;
  }

  // EXランク（HighよりさらにHighの上）
  const isEx = !item.action_points && (item.ex_rank === true || item.final_ex_rank === true);
  
  const score = item.total_score || item.final_score || 0;
  const yearMonth = item.year_month;
  const consecutiveMonths = item.consecutive_months || 1;

  // ── 経過日数計算 ──────────────────────────────────
  // ① アクションポイントに追加されてから何日経過したか（created_at基準）
  let addedDaysAgo = null;
  if (item.created_at) {
    const addedDate = new Date(item.created_at);
    const nowJst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
    addedDaysAgo = Math.floor((nowJst - addedDate) / (1000 * 60 * 60 * 24));
  }

  // ② 今月最初のDiscord送信から何日経過したか
  // redListDiscordLogs は降順なので末尾 [length-1] が最古
  let firstDiscordDaysAgo = null;
  const logKey = `${item.student_id}_${yearMonth}`;
  const logsForItem = redListDiscordLogs[logKey];
  if (logsForItem && logsForItem.length > 0) {
    const firstLog = logsForItem[logsForItem.length - 1]; // 最古
    const firstSentDate = new Date(firstLog.sent_at);
    const nowJst2 = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
    firstDiscordDaysAgo = Math.floor((nowJst2 - firstSentDate) / (1000 * 60 * 60 * 24));
  }
  // ─────────────────────────────────────────────────
  
  // Get satisfaction average from red list data (preferred) or surveyStatsCache (fallback)
  let satisfactionDisplay = '<span class="text-gray-400">-</span>';
  const satisfactionAvg = item.satisfaction_avg || item.final_satisfaction_avg;
  
  if (satisfactionAvg !== null && satisfactionAvg !== undefined) {
    const avg = parseFloat(satisfactionAvg);
    const color = avg >= 8 ? 'text-green-600' : avg >= 6 ? 'text-yellow-600' : 'text-red-600';
    satisfactionDisplay = `<span class="${color} font-semibold">${avg.toFixed(1)}</span>`;
  } else {
    // Fallback to surveyStatsCache
    const surveyStats = surveyStatsCache[item.student_id];
    if (surveyStats && surveyStats.latestSatisfaction) {
      const sat = surveyStats.latestSatisfaction;
      const average = sat.average || 0;
      const color = average >= 8 ? 'text-green-600' : average >= 6 ? 'text-yellow-600' : 'text-red-600';
      satisfactionDisplay = `<span class="${color} font-semibold">${average.toFixed(1)}</span>`;
    }
  }
  
  // Build score breakdown
  const satisfactionScore = item.satisfaction_score || 0;
  const absenceScore = item.absence_score || 0;
  const surveyScore = item.survey_score || 0;
  const rescheduleScore = item.reschedule_score || 0;
  const reservationScore = item.reservation_score || 0;
  
  const scoreBreakdown = item.action_points ? renderActionPointSummary(item.action_points) : `
    <div class="mt-2 text-xs">
      <button data-red-list-read-action="score" data-red-list-student-id="${escapeHtml(String(item.student_id)).replace(/"/g, '&quot;')}"
              class="text-blue-600 hover:text-blue-800" 
              title="スコア内訳を表示">
        <i class="fas fa-list-ul"></i> スコア内訳
      </button>
      <div id="score-breakdown-${escapeHtml(String(item.student_id)).replace(/"/g, '&quot;')}" class="hidden mt-2 bg-gray-50 p-3 rounded border border-gray-200">
        <div class="grid grid-cols-2 gap-2 text-sm">
          <div class="flex justify-between">
            <span class="text-gray-600">満足度 (0-4):</span>
            <span class="font-semibold ${satisfactionScore > 0 ? 'text-red-600' : 'text-green-600'}">${satisfactionScore}点</span>
          </div>
          <div class="flex justify-between">
            <span class="text-gray-600">欠席 (0-3):</span>
            <span class="font-semibold ${absenceScore > 0 ? 'text-red-600' : 'text-green-600'}">${absenceScore}点</span>
          </div>
          <div class="flex justify-between">
            <span class="text-gray-600">アンケート (0-1):</span>
            <span class="font-semibold ${surveyScore > 0 ? 'text-red-600' : 'text-green-600'}">${surveyScore}点</span>
          </div>
          <div class="flex justify-between">
            <span class="text-gray-600">リスケ (0-1):</span>
            <span class="font-semibold ${rescheduleScore > 0 ? 'text-red-600' : 'text-green-600'}">${rescheduleScore}点</span>
          </div>
          <div class="flex justify-between">
            <span class="text-gray-600">予約 (0-1):</span>
            <span class="font-semibold ${reservationScore > 0 ? 'text-red-600' : 'text-green-600'}">${reservationScore}点</span>
          </div>
          <div class="flex justify-between border-t border-gray-300 pt-2">
            <span class="text-gray-800 font-bold">合計:</span>
            <span class="font-bold text-gray-900">${score}点</span>
          </div>
        </div>
      </div>
    </div>
  `;
  
  const cs = item.correspondence_status || '未対応';
  const ao = item.assigned_to || '';
  const statusColor =
    cs === '対応済み' ? 'bg-green-100 text-green-700 border-green-300' :
    cs === '対応中'   ? 'bg-yellow-100 text-yellow-700 border-yellow-300' :
                        'bg-red-50 text-red-600 border-red-200';

  return `
    <div class="bg-white border border-gray-200 rounded-xl shadow-sm mb-3 hover:shadow-md transition-shadow">
      <!-- カード上部：ランク＋生徒情報＋操作 -->
      <div class="flex items-start gap-3 p-4">

        <!-- ① ランクバッジ（縦中央） -->
        <div class="flex-shrink-0 flex flex-col items-center pt-0.5">
          ${isEx ? `
          <span class="inline-flex items-center justify-center w-14 py-1 rounded-t-lg bg-purple-600 text-white font-black text-sm leading-tight text-center">
            EX
          </span>
          <span class="inline-flex items-center justify-center w-14 py-1 rounded-b-lg ${rankColor} font-bold text-sm leading-tight text-center">
            ${rankText}
          </span>
          ` : `
          <span class="inline-flex items-center justify-center w-14 py-1.5 rounded-lg ${rankColor} font-bold text-sm leading-tight text-center">
            ${rankText}
          </span>
          `}
          <span class="text-xs font-bold text-gray-500 mt-1">${score}点</span>
        </div>

        <!-- ② 生徒情報（中央・flex-1で広がる） -->
        <div class="flex-1 min-w-0">
          <!-- 氏名行 -->
          <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span class="text-xs font-mono text-gray-400">${attribute(item.student_id)}</span>
            <span class="text-base font-bold text-gray-900">${escapeHtml(String(studentName))}</span>
            <span class="text-xs text-gray-500"><i class="fas fa-user-tie mr-0.5"></i>${escapeHtml(String(tutorName))}</span>
          </div>
          <!-- SNS・日付行 -->
          <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1">
            ${notionUrl !== '#'
              ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-400 hover:text-blue-600 text-sm"><i class="fas fa-file-alt"></i></a>`
              : '<i class="fas fa-file-alt text-gray-200 text-sm"></i>'}
            ${discordUrl !== '#'
              ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-gray-400 hover:text-purple-600 text-sm"><i class="fab fa-discord"></i></a>`
              : '<i class="fab fa-discord text-gray-200 text-sm"></i>'}
            ${youtubeId
              ? `<a href="${safeLink(formatYouTubeUrl(youtubeId))}" target="_blank" rel="noopener noreferrer" class="text-gray-400 hover:text-red-600 text-sm"><i class="fab fa-youtube"></i></a>`
              : '<i class="fab fa-youtube text-gray-200 text-sm"></i>'}
            ${xId
              ? `<a href="${safeLink(formatXUrl(xId))}" target="_blank" rel="noopener noreferrer" class="text-gray-400 hover:text-blue-400 text-sm"><i class="fab fa-x-twitter"></i></a>`
              : '<i class="fab fa-x-twitter text-gray-200 text-sm"></i>'}
            <span class="text-xs text-gray-400"><i class="fas fa-calendar-alt mr-0.5"></i>${attribute(yearMonth)}</span>
            <span class="text-xs text-gray-400"><i class="fas fa-redo-alt mr-0.5"></i>連続 ${escapeHtml(String(consecutiveMonths))}ヶ月</span>
            ${isEx && item.ex_reason
              ? `<span class="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-full bg-purple-100 text-purple-700 font-semibold"><i class="fas fa-comment-alt"></i>${escapeHtml(item.ex_reason)}</span>`
              : ''}
            ${continuedMonths !== null
              ? `<span class="text-xs text-blue-500 font-semibold"><i class="fas fa-hourglass-half mr-0.5"></i>継続 ${continuedMonths}ヶ月</span>`
              : ''}
          </div>
          <!-- 経過日数行 -->
          <div class="flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1">
            ${addedDaysAgo !== null
              ? `<span class="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-full ${addedDaysAgo >= 14 ? 'bg-red-100 text-red-700' : addedDaysAgo >= 7 ? 'bg-orange-100 text-orange-700' : 'bg-gray-100 text-gray-600'} font-semibold">
                  <i class="fas fa-calendar-plus"></i>追加から${addedDaysAgo}日
                </span>`
              : ''}
            ${firstDiscordDaysAgo !== null
              ? `<span class="inline-flex items-center gap-1 text-xs px-1.5 py-0.5 rounded-full ${firstDiscordDaysAgo >= 14 ? 'bg-purple-100 text-purple-700' : firstDiscordDaysAgo >= 7 ? 'bg-indigo-100 text-indigo-700' : 'bg-indigo-50 text-indigo-500'} font-semibold">
                  <i class="fab fa-discord"></i>初回送信から${firstDiscordDaysAgo}日
                </span>`
              : ''}
          </div>
          <!-- 満足度 -->
          <div class="mt-1.5 text-xs text-gray-500">
            今月の満足度: ${satisfactionDisplay}
          </div>
        </div>

        <!-- ③ 操作エリア（右端・固定幅） -->
        <div class="flex-shrink-0 flex flex-col items-end gap-2 min-w-[9rem]">
          <!-- 対応状況（今月・過去タブ共通） -->
          <select data-red-list-card-action="status" ${cardData}
                  id="rl-status-${attribute(item.student_id)}"
                  class="w-full border ${statusColor} rounded-lg px-2 py-1.5 text-xs font-semibold focus:ring-2 focus:ring-blue-400 cursor-pointer">
            <option value="未対応"  ${cs === '未対応'  ? 'selected' : ''}>未対応</option>
            <option value="対応中"  ${cs === '対応中'  ? 'selected' : ''}>対応中</option>
            <option value="対応済み" ${cs === '対応済み' ? 'selected' : ''}>対応済み</option>
          </select>
          <!-- 担当者（今月・過去タブ共通） -->
          <div class="flex items-center w-full border border-gray-200 rounded-lg px-2 py-1 bg-gray-50 gap-1">
            <i class="fas fa-user-tie text-indigo-300 text-xs flex-shrink-0"></i>
            <input id="rl-assigned-${attribute(item.student_id)}" type="text"
                   value="${attribute(ao)}"
                   placeholder="担当者名"
                   data-red-list-card-action="assigned" ${cardData}
                   class="bg-transparent text-xs text-gray-700 placeholder-gray-300 w-full focus:outline-none min-w-0">
          </div>
          <!-- Discord送信ボタン -->
          <button data-red-list-card-action="send-prepare" ${cardData}
                  class="w-full flex items-center justify-center gap-1 bg-indigo-600 hover:bg-indigo-700 text-white px-3 py-1.5 rounded-lg text-xs font-semibold transition shadow-sm">
            <i class="fab fa-discord"></i>Discord送信
          </button>
          <!-- EXランク手動設定ボタン -->
          <button data-red-list-card-action="ex" ${cardData}
                  id="ex-rank-btn-${attribute(item.student_id)}"
                  class="w-full flex items-center justify-center gap-1 ${isEx ? 'bg-purple-600 hover:bg-purple-700 text-white' : 'bg-gray-100 hover:bg-purple-100 text-gray-600 hover:text-purple-700'} px-3 py-1.5 rounded-lg text-xs font-semibold transition shadow-sm border ${isEx ? 'border-purple-600' : 'border-gray-300'}">
            <span class="font-black">EX</span>${isEx ? ' 解除' : ' 手動設定'}
          </button>
        </div>

      </div>

      <!-- カード下部：スコア内訳＋Discord送信ログ（折りたたみ） -->
      <div class="border-t border-gray-100 px-4 pb-2 pt-1">
        ${isHistory && item.action_points ? `<p class="text-xs text-gray-500 mt-2">${item.snapshot_saved_at ? '月末固定保存：' + escapeHtml(String(item.snapshot_saved_at)) : '月末固定保存前の最終評価記録'}</p>` : ''}
        ${scoreBreakdown}
        ${renderRedListDiscordLogs(item.student_id, yearMonth)}
      </div>
    </div>
  `;
}

function updateRedListStats() {
  // 過去タブが選択中なら historyRedListData を、現在タブなら currentRedListData を使う
  const isHistory = currentRedListTab === 'history';
  const data = getFilteredActionPointData(isHistory ? historyRedListData : currentRedListData);
  const rankField = isHistory ? 'final_rank' : 'rank';
  const exField   = isHistory ? 'final_ex_rank' : 'ex_rank';

  const ex     = data.filter(item => !item.action_points || item.action_points.ratio == null).length;
  const high   = data.filter(item => item[rankField] === 'high').length;
  const middle = data.filter(item => item[rankField] === 'middle').length;
  const low    = data.filter(item => item.action_points ? item.action_points.rank === 'none' : item[rankField] === 'low').length;
  const resolved = data.filter(item => item.correspondence_status === '対応済み').length;
  
  const exEl = document.getElementById('redlist-count-ex');
  if (exEl) exEl.textContent = ex;
  document.getElementById('redlist-count-high').textContent = high;
  document.getElementById('redlist-count-middle').textContent = middle;
  document.getElementById('redlist-count-low').textContent = low;
  document.getElementById('redlist-count-resolved').textContent = resolved;
}

function showScoreBreakdown(studentId) {
  const breakdownElement = document.getElementById(`score-breakdown-${studentId}`);
  if (breakdownElement) {
    breakdownElement.classList.toggle('hidden');
  }
}

const redListPendingWrites = new Set();
let exReasonTarget = null;
let exReasonGeneration = 0;
function redListWriteContext(studentId, yearMonth, action) {
  const root = document.getElementById('content');
  const tab = currentRedListTab;
  const panel = document.getElementById(tab === 'history' ? 'redlist-history-content' : 'redlist-current-content');
  if (!root || !panel || !root.contains(panel) || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) ||
      currentPage !== 'red-list' || !['current', 'history'].includes(tab) ||
      typeof studentId !== 'string' || !studentId || !/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/.test(yearMonth || '')) return null;
  const data = tab === 'history' ? historyRedListData : currentRedListData;
  const entry = data.find(row => row.student_id === studentId && row.year_month === yearMonth);
  const select = tab === 'history' ? document.getElementById('redlist-history-month') : null;
  const controls = [...panel.querySelectorAll('[data-red-list-card-action]')].filter(control =>
    control.dataset.redListCardAction === action && control.dataset.redListStudentId === studentId && control.dataset.redListYearMonth === yearMonth);
  if (!entry || !controls.length || controls.some(control => control.disabled) || (tab === 'history' && select?.value !== yearMonth)) return null;
  const state = { root, panel, tab, entry, controls, token: sessionToken, userId: currentUser.id, role: currentUser.role };
  state.current = () => sessionToken === state.token && currentUser?.id === state.userId && currentUser?.role === state.role &&
    currentPage === 'red-list' && currentRedListTab === tab && document.getElementById('content') === root &&
    document.getElementById(tab === 'history' ? 'redlist-history-content' : 'redlist-current-content') === panel &&
    controls.some(control => panel.contains(control)) &&
    (tab !== 'history' || (document.getElementById('redlist-history-month') === select && select.value === yearMonth)) &&
    (tab === 'history' ? historyRedListData : currentRedListData).find(row => row.student_id === studentId && row.year_month === yearMonth) === entry;
  return state;
}
function beginRedListWrite(studentId, yearMonth, action) {
  const key = JSON.stringify([studentId, yearMonth, action]);
  if (redListPendingWrites.has(key)) return null;
  const state = redListWriteContext(studentId, yearMonth, action);
  if (!state) return null;
  redListPendingWrites.add(key);
  state.controls.forEach(control => { control.disabled = true; });
  state.finish = () => {
    redListPendingWrites.delete(key);
    if (state.current()) state.controls.forEach(control => { if (state.panel.contains(control)) control.disabled = false; });
  };
  return state;
}

async function updateRedListStatus(studentId, yearMonth, status) {
  if (!['未対応', '対応中', '対応済み'].includes(status)) return;
  const state = beginRedListWrite(studentId, yearMonth, 'status');
  if (!state) return;
  const previous = state.entry.correspondence_status || '未対応';
  try {
    const res = await axios.patch(`${API_BASE}/api/red-list/${encodeURIComponent(studentId)}/status`, {
      yearMonth, correspondence_status: status
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Red list status rejected');
    state.entry.correspondence_status = status;
    updateRedListStats();
    showNotification(status === '対応済み' ? '対応済みに変更しました' : status === '対応中' ? '対応中に変更しました' : '未対応に変更しました', 'success');
  } catch {
    if (!state.current()) return;
    state.controls.forEach(control => { control.value = previous; });
    console.error('Red list status update failed');
    showNotification('ステータスの更新に失敗しました', 'error');
  } finally { state.finish(); }
}

async function updateRedListAssigned(studentId, yearMonth, assignedTo) {
  if (typeof assignedTo !== 'string') return;
  const state = beginRedListWrite(studentId, yearMonth, 'assigned');
  if (!state) return;
  const previous = state.entry.assigned_to || '';
  try {
    const res = await axios.patch(`${API_BASE}/api/red-list/${encodeURIComponent(studentId)}/status`, {
      yearMonth, assigned_to: assignedTo
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Red list assignment rejected');
    state.entry.assigned_to = assignedTo;
    showNotification('担当者を更新しました', 'success');
  } catch {
    if (!state.current()) return;
    state.controls.forEach(control => { control.value = previous; });
    console.error('Red list assignment update failed');
    showNotification('担当者の更新に失敗しました', 'error');
  } finally { state.finish(); }
}

async function toggleExRank(studentId, yearMonth, currentEx) {
  const state = redListWriteContext(studentId, yearMonth, 'ex');
  if (!state) return;
  if (state.entry.ex_rank === true || state.entry.final_ex_rank === true) await confirmClearExRank(studentId, yearMonth);
  else openExReasonModal(studentId, yearMonth);
}

function openExReasonModal(studentId, yearMonth) {
  const state = redListWriteContext(studentId, yearMonth, 'ex');
  const modal = document.getElementById('ex-reason-modal');
  if (!state || !modal || redListPendingWrites.has(JSON.stringify([studentId, yearMonth, 'ex']))) return;
  exReasonGeneration++;
  exReasonTarget = { state, studentId, yearMonth, modal };
  document.getElementById('ex-reason-student-id').value = studentId;
  document.getElementById('ex-reason-year-month').value = yearMonth;
  document.getElementById('ex-reason-input').value = '';
  modal.classList.remove('hidden');
  const target = exReasonTarget;
  setTimeout(() => { if (exReasonTarget === target && state.current()) document.getElementById('ex-reason-input')?.focus(); }, 100);
}

function closeExReasonModal() {
  exReasonGeneration++;
  exReasonTarget = null;
  document.getElementById('ex-reason-modal')?.classList.add('hidden');
  for (const id of ['ex-reason-student-id', 'ex-reason-year-month', 'ex-reason-input']) {
    const input = document.getElementById(id);
    if (input) input.value = '';
  }
}

async function confirmExRank() {
  const target = exReasonTarget;
  if (!target || !target.state.current() || document.getElementById('ex-reason-modal') !== target.modal ||
      document.getElementById('ex-reason-student-id')?.value !== target.studentId ||
      document.getElementById('ex-reason-year-month')?.value !== target.yearMonth) return;
  const reason = document.getElementById('ex-reason-input').value.trim();
  const state = beginRedListWrite(target.studentId, target.yearMonth, 'ex');
  if (!state) return;
  closeExReasonModal();
  await saveRedListExRank(state, target.studentId, target.yearMonth, true, reason || null);
}

async function confirmClearExRank(studentId, yearMonth) {
  const state = beginRedListWrite(studentId, yearMonth, 'ex');
  if (!state) return;
  await saveRedListExRank(state, studentId, yearMonth, false, null);
}

async function saveRedListExRank(state, studentId, yearMonth, enabled, reason) {
  const generation = exReasonGeneration;
  const current = () => state.current() && generation === exReasonGeneration;
  try {
    const res = await axios.patch(`${API_BASE}/api/red-list/${encodeURIComponent(studentId)}/ex-rank`, {
      yearMonth, ex_rank: enabled, ...(enabled ? { ex_reason: reason } : {})
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Red list EX rejected');
    // This API updates red_list only, not historical snapshot fields.
    const entry = currentRedListData.find(row => row.student_id === studentId && row.year_month === yearMonth);
    if (entry) { entry.ex_rank = enabled; entry.ex_reason = enabled ? reason : null; }
    updateRedListStats();
    if (state.tab === 'current') renderRedListCurrentList();
    showNotification(enabled ? 'EXランクを設定しました' : 'EXランクを解除しました', 'success');
  } catch {
    if (!current()) return;
    console.error('Red list EX update failed');
    showNotification('EXランクの更新に失敗しました', 'error');
  } finally { state.finish(); }
}

function populateRedListHistoryMonths() {
  const select = document.getElementById('redlist-history-month');
  if (select?.type === 'month') return;
  const today = new Date();
  
  for (let i = 1; i <= 12; i++) {
    const date = new Date(today.getFullYear(), today.getMonth() - i, 1);
    const yearMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    const displayText = `${date.getFullYear()}年${date.getMonth() + 1}月`;
    
    const option = document.createElement('option');
    option.value = yearMonth;
    option.textContent = displayText;
    select.appendChild(option);
  }
}

async function loadRedListHistoryData() {
  const state = beginRedListRead('history', ['redlist-history-month', 'redlist-history-loading', 'redlist-history-content']);
  if (!state || currentPage !== 'red-list') return;
  const select = document.getElementById('redlist-history-month');
  const loading = document.getElementById('redlist-history-loading');
  const content = document.getElementById('redlist-history-content');
  const yearMonth = select.value;
  const sameRead = state.current;
  state.current = () => sameRead() && select.value === yearMonth;
  if (!yearMonth) {
    historyRedListData = [];
    content.innerHTML = '';
    loading.classList.add('hidden');
    return;
  }
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(yearMonth)) return;
  try {
    loading.classList.remove('hidden');
    content.innerHTML = '';
    const [response] = await Promise.all([
      axios.get(`${API_BASE}/api/red-list/history?yearMonth=${encodeURIComponent(yearMonth)}`, { headers: { Authorization: `Bearer ${state.token}` } }),
      fetchRedListDiscordLogs(yearMonth, state)
    ]);
    if (!state.current()) return;
    if (response.data.success) {
      historyRedListData = response.data.data.filter(item =>
        item.action_points || item.final_rank === 'high' || item.final_rank === 'middle' || item.final_rank === 'low' || item.final_ex_rank === true
      );
      renderRedListHistoryList();
      updateRedListStats();
    }
  } catch {
    if (!state.current()) return;
    console.error('Red list history load failed');
    content.innerHTML = '<div class="text-center py-8 text-red-600">データの読み込みに失敗しました</div>';
  } finally {
    if (state.current()) loading.classList.add('hidden');
  }
}

function renderRedListHistoryList() {
  const container = document.getElementById('redlist-history-content');
  
  populateActionPointFilters();
  const visibleData = getFilteredActionPointData(historyRedListData);
  if (visibleData.length === 0) {
    container.innerHTML = `
      <div class="text-center py-12">
        <i class="fas fa-check-circle text-6xl text-green-400 mb-4"></i>
        <p class="text-xl font-medium text-gray-600">該当する生徒はいません</p>
        <p class="text-sm text-gray-500 mt-2">この月のアクションポイントデータがありません</p>
      </div>
    `;
    return;
  }
  
  visibleData.sort((a, b) => b.final_score - a.final_score);
  
  container.innerHTML = visibleData.map(item => renderRedListStudentCard(item, true)).join('');
}


// ═══════════════════════════════════════════════════════════════
//  アクションポイント Discord 送信ログ表示
// ═══════════════════════════════════════════════════════════════

/** カード内の送信履歴ミニ表示 */
function renderRedListDiscordLogs(studentId, yearMonth) {
  const key = `${studentId}_${yearMonth}`;
  const logs = redListDiscordLogs[key];
  if (!logs || logs.length === 0) return '';

  const latest = logs[0]; // 最新1件
  const sentAt = new Date(latest.sent_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

  const allRows = logs.map(l => {
    const t = new Date(l.sent_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo',
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: '2-digit', minute: '2-digit' });
    return `<div class="border-b border-indigo-100 py-1 last:border-0">
      <div class="text-xs text-gray-500">${t} ／ ${escapeHtml(String(l.sent_by || '-'))}</div>
      <div class="text-xs font-medium text-indigo-700 truncate">${escapeHtml(String(l.message_title || String(l.message_content || '').slice(0,30)+'…'))}</div>
    </div>`;
  }).join('');

  return `
    <div class="mt-2">
      <button data-red-list-read-action="log" data-red-list-student-id="${escapeHtml(String(studentId)).replace(/"/g, '&quot;')}" data-red-list-year-month="${escapeHtml(String(yearMonth)).replace(/"/g, '&quot;')}"
              class="text-xs text-indigo-600 hover:text-indigo-800 flex items-center space-x-1">
        <i class="fab fa-discord"></i>
        <span>送信済み ${logs.length}件（最終: ${sentAt}）</span>
        <i class="fas fa-chevron-down text-xs" id="rl-log-chevron-${escapeHtml(String(studentId)).replace(/"/g, '&quot;')}"></i>
      </button>
      <div id="rl-log-detail-${escapeHtml(String(studentId)).replace(/"/g, '&quot;')}" class="hidden mt-1 bg-indigo-50 border border-indigo-200 rounded-lg p-2 max-h-40 overflow-y-auto">
        ${allRows}
      </div>
    </div>`;
}

function toggleRedListLogDetail(studentId, yearMonth) {
  const el = document.getElementById(`rl-log-detail-${studentId}`);
  const chevron = document.getElementById(`rl-log-chevron-${studentId}`);
  if (!el) return;
  const isHidden = el.classList.toggle('hidden');
  if (chevron) chevron.className = isHidden
    ? 'fas fa-chevron-down text-xs'
    : 'fas fa-chevron-up text-xs';
}

// ═══════════════════════════════════════════════════════════════
//  CSV 出力
// ═══════════════════════════════════════════════════════════════

function exportRedListCsv() {
  // 現在タブ or 過去タブのデータを使用
  const isHistory = currentRedListTab === 'history';
  const data = getFilteredActionPointData(isHistory ? historyRedListData : currentRedListData);

  if (!data || data.length === 0) {
    showNotification('出力するデータがありません', 'error');
    return;
  }

  const actionColumns = [...new Set(data.flatMap(item => (item.action_points?.items || []).map(rule => rule.key)))];
  // CSV ヘッダー
  const headers = [
    '生徒名',
    '学籍番号',
    'EXランク',
    'ランク',
    'アクションポイントスコア',
    '対応状況',
    '担当者',
    '継続月数',
    '追加からの経過日数',
    'Discord初回送信からの経過日数',
    'Discord送信回数',
    'Discord送信履歴（最終送信日時）',
    'Discord送信履歴（タイトル）',
    'Discord送信者',
    '加点割合(%)', '評価済み項目数',
    ...actionColumns.map(key => data.flatMap(item => item.action_points?.items || []).find(rule => rule.key === key)?.label || key),
  ];

  const rows = data.map(item => {
    const student = students.find(s => s.student_id === item.student_id);
    const studentName = item.snapshot_saved_at ? item.student_name || '不明' : student ? student.name : item.student_name || '不明';
    const score = item.total_score ?? item.final_score ?? 0;
    const rank = (item.rank || item.final_rank || '-').toUpperCase();
    const exRank = (item.ex_rank || item.final_ex_rank) ? 'EX' : '';
    const yearMonth = item.year_month;

    // 継続月数
    const suspensionMonths = student?.suspension_months || 0;
    const continuedMonths = student?.lesson_start_date
      ? calculateContinuedMonths(student.lesson_start_date, suspensionMonths)
      : '';

    // 追加からの経過日数
    let csvAddedDaysAgo = '';
    if (item.created_at) {
      const addedDate = new Date(item.created_at);
      const nowJst = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
      csvAddedDaysAgo = Math.floor((nowJst - addedDate) / (1000 * 60 * 60 * 24));
    }

    // Discord送信ログ
    const key = `${item.student_id}_${yearMonth}`;
    const logs = redListDiscordLogs[key] || [];
    const sendCount = logs.length;

    // 初回送信からの経過日数（最古ログ）
    let csvFirstDiscordDaysAgo = '';
    if (logs.length > 0) {
      const firstLog = logs[logs.length - 1]; // 降順なので末尾が最古
      const firstSentDate = new Date(firstLog.sent_at);
      const nowJst2 = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Tokyo' }));
      csvFirstDiscordDaysAgo = Math.floor((nowJst2 - firstSentDate) / (1000 * 60 * 60 * 24));
    }

    // 最終送信日時・タイトル・送信者（最新1件）
    let lastSentAt = '';
    let lastTitle = '';
    let lastSender = '';
    if (logs.length > 0) {
      const latest = logs[0]; // 降順で並んでいるので [0] が最新
      lastSentAt = new Date(latest.sent_at).toLocaleString('ja-JP', {
        timeZone: 'Asia/Tokyo',
        year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit'
      });
      lastTitle  = latest.message_title || latest.message_content?.slice(0, 30) || '';
      lastSender = latest.sent_by || '';
    }

    return [
      studentName,
      item.student_id,
      exRank,
      rank,
      score,
      item.correspondence_status || '未対応',
      item.assigned_to || '',
      continuedMonths,
      csvAddedDaysAgo,
      csvFirstDiscordDaysAgo,
      sendCount,
      lastSentAt,
      lastTitle,
      lastSender,
      item.action_points?.ratio == null ? '' : (item.action_points.ratio * 100).toFixed(1),
      item.action_points?.evaluated ?? '',
      ...actionColumns.map(key => { const rule = item.action_points?.items.find(rule => rule.key === key); return rule?.status === 'evaluated' ? rule.point : rule?.status === 'exempt' ? '対象外' : '未取得'; }),
    ];
  });

  // CSV 文字列生成（ダブルクォート囲み・カンマエスケープ）
  const escapeCsvCell = v => {
    const s = String(v ?? '');
    if (s.includes(',') || s.includes('"') || s.includes('\n')) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const csvLines = [
    headers.map(escapeCsvCell).join(','),
    ...rows.map(row => row.map(escapeCsvCell).join(','))
  ];
  const csvContent = '\uFEFF' + csvLines.join('\n'); // BOM付き UTF-8（Excel対応）

  // ダウンロード
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth()+1).padStart(2,'0')}${String(now.getDate()).padStart(2,'0')}`;
  const label = isHistory ? 'history' : 'current';
  const filename = `redlist_${label}_${ymd}.csv`;

  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  showNotification(`CSV出力完了: ${rows.length}件`, 'success');
}


// ═══════════════════════════════════════════════════════════════
//  Discord 送信ログ一括取得（ページ表示時・送信後に呼ぶ）
// ═══════════════════════════════════════════════════════════════

async function fetchRedListDiscordLogs(yearMonth, parentRead = null) {
  const ym = yearMonth || getCurrentYearMonthStr();
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(ym)) return;
  const state = beginRedListRead(`logs:${ym}`);
  if (!state || currentPage !== 'red-list') return;
  const current = () => state.current() && (!parentRead || parentRead.current());
  try {
    const res = await axios.get(`${API_BASE}/api/red-list/discord/logs?yearMonth=${encodeURIComponent(ym)}`, {
      headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!current()) return;
    if (res.data.success) {
      // Replace only this month's logs; concurrent current/history reads must not erase each other.
      const next = Object.fromEntries(Object.entries(redListDiscordLogs).filter(([key, logs]) => !logs.some(log => log.year_month === ym)));
      for (const log of res.data.data) {
        if (log.year_month !== ym) continue;
        const key = `${log.student_id}_${log.year_month}`;
        if (!next[key]) next[key] = [];
        next[key].push(log);
      }
      redListDiscordLogs = next;
    }
  } catch {
    if (current()) console.warn('Discord logs fetch failed');
  }
}

function getCurrentYearMonthStr() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}`;
}

// ═══════════════════════════════════════════════════════════════
//  Discord 送信モーダル
// ═══════════════════════════════════════════════════════════════

let _rlDiscordTarget = { studentId: null, studentName: null, yearMonth: null };

async function openRedListDiscordModal(studentId, studentName, yearMonth) {
  const state = beginRedListRead('discord-prepare', ['redlist-discord-modal']);
  if (!state || currentPage !== 'red-list' || !['admin', 'leader'].includes(state.role)) return;
  const target = { studentId, studentName, yearMonth };
  const current = () => state.current() && _rlDiscordTarget === target;
  document.getElementById('redlist-discord-modal').classList.add('hidden');
  clearRedListAuthenticatedImage(document.getElementById('redlist-discord-modal-img'), document.getElementById('redlist-discord-modal-img-wrap'));
  _rlDiscordTarget = target;

  // 生徒名表示
  document.getElementById('redlist-discord-modal-student').textContent =
    `${studentId} ${studentName}`;

  // テンプレート選択肢を最新状態に更新
  if (redListMessages.length === 0) {
    if (!await loadRedListMessages(true)) {
      if (current()) showNotification('送信準備に失敗しました。再度開いてください', 'error');
      return;
    }
  }
  if (!current()) return;
  populateRedListDiscordSelect();

  // 送信者選択肢を最新状態に更新
  if (redListSenders.length === 0) {
    if (!await loadRedListSenders(true)) {
      if (current()) showNotification('送信準備に失敗しました。再度開いてください', 'error');
      return;
    }
  }
  if (!current()) return;
  populateRedListSenderSelect();

  // テキストエリア・画像・送信者をリセット
  document.getElementById('redlist-discord-modal-content').value = '';
  document.getElementById('redlist-discord-sender-select').value = '';
  document.getElementById('redlist-discord-booking-url-wrap').classList.add('hidden');

  // モーダル表示
  document.getElementById('redlist-discord-modal').classList.remove('hidden');
}

function closeRedListDiscordModal() {
  clearRedListAuthenticatedImage(document.getElementById('redlist-discord-modal-img'), document.getElementById('redlist-discord-modal-img-wrap'));
  document.getElementById('redlist-discord-modal').classList.add('hidden');
  _rlDiscordTarget = { studentId: null, studentName: null, yearMonth: null };
}

/** 送信者ドロップダウンを描画 */
function populateRedListSenderSelect() {
  const sel = document.getElementById('redlist-discord-sender-select');
  sel.innerHTML = '<option value="">送信者を選択しない</option>';
  redListSenders.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    opt.dataset.bookingUrl = s.booking_url;
    sel.appendChild(opt);
  });
}

/** 送信者選択変更 → 予約URLプレビュー */
function onRedListSenderSelectChange() {
  const sel     = document.getElementById('redlist-discord-sender-select');
  const opt     = sel.options[sel.selectedIndex];
  const urlWrap = document.getElementById('redlist-discord-booking-url-wrap');
  const urlSpan = document.getElementById('redlist-discord-booking-url-preview');
  if (opt && opt.dataset.bookingUrl) {
    urlSpan.textContent = opt.dataset.bookingUrl;
    urlWrap.classList.remove('hidden');
  } else {
    urlWrap.classList.add('hidden');
    urlSpan.textContent = '';
  }
}

function populateRedListDiscordSelect() {
  const sel = document.getElementById('redlist-discord-modal-select');
  sel.innerHTML = '<option value="">テンプレートを選択...</option>';
  redListMessages.forEach(m => {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.title;
    opt.dataset.content = m.content;
    opt.dataset.hasImage = m.has_image ? '1' : '';
    sel.appendChild(opt);
  });
}

function onRedListMessageSelectChange() {
  const sel       = document.getElementById('redlist-discord-modal-select');
  const opt       = sel.options[sel.selectedIndex];
  const textarea  = document.getElementById('redlist-discord-modal-content');
  const imgWrap   = document.getElementById('redlist-discord-modal-img-wrap');
  const imgEl     = document.getElementById('redlist-discord-modal-img');
  const { studentName } = _rlDiscordTarget;

  if (opt && opt.dataset.content) {
    // 〇〇 → 生徒名をプレビュー表示（実際の置換はサーバー側で行う）
    let preview = opt.dataset.content;
    if (studentName) {
      preview = preview.replace(/〇〇/g, studentName).replace(/○○/g, studentName);
    }
    textarea.value = preview;

    // 添付画像プレビュー
    if (opt.dataset.hasImage === '1') {
      const msgId = opt.value;
      loadRedListAuthenticatedImage(imgEl, msgId, imgWrap);
    } else {
      clearRedListAuthenticatedImage(imgEl, imgWrap);
    }
  } else if (!sel.value) {
    textarea.value = '';
    clearRedListAuthenticatedImage(imgEl, imgWrap);
  }
}

const redListPendingSends = new Set();
const redListSendButtonOwners = new WeakMap();
function redListSendSelection(value, rows) {
  if (value === '') return null;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) return undefined;
  const id = Number(value);
  return rows.some(row => Number(row.id) === id) ? id : undefined;
}
function redListSendContext(test = false) {
  const root = document.getElementById('content');
  const modalId = test ? 'redlist-test-send-modal' : 'redlist-discord-modal';
  const buttonId = test ? 'redlist-test-send-btn' : 'redlist-discord-send-btn';
  const modal = document.getElementById(modalId), button = document.getElementById(buttonId);
  if (!root || !modal || !button || !root.contains(modal) || !modal.contains(button) || modal.classList.contains('hidden') || button.disabled ||
      !sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'red-list') return null;
  const fieldIds = test ? ['redlist-test-send-message-id', 'redlist-test-send-sender-select'] :
    ['redlist-discord-modal-select', 'redlist-discord-sender-select', 'redlist-discord-modal-content'];
  const fields = fieldIds.map(id => [id, document.getElementById(id)]);
  if (fields.some(([,field]) => !field || !modal.contains(field))) return null;
  const values = fields.map(([,field]) => field.value);
  const state = {root, modal, button, token:sessionToken, userId:currentUser.id, role:currentUser.role, tab:currentRedListTab,
    target: test ? modal.dataset.redListSendGeneration : _rlDiscordTarget};
  state.viewCurrent = () => sessionToken === state.token && currentUser?.id === state.userId && currentUser?.role === state.role &&
    currentPage === 'red-list' && currentRedListTab === state.tab && document.getElementById('content') === root &&
    document.getElementById(modalId) === modal && document.getElementById(buttonId) === button &&
    fields.every(([id,field]) => document.getElementById(id) === field && modal.contains(field));
  state.current = () => state.viewCurrent() && !modal.classList.contains('hidden') && fields.every(([,field], index) => field.value === values[index]) &&
    (test ? modal.dataset.redListSendGeneration === state.target : _rlDiscordTarget === state.target);
  return state;
}
function beginRedListSend(state, key) {
  if (redListPendingSends.has(key)) return false;
  redListPendingSends.add(key);
  redListSendButtonOwners.set(state.button, state);
  const original = state.button.innerHTML;
  state.button.disabled = true;
  state.button.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>送信中...';
  state.finish = () => {
    redListPendingSends.delete(key);
    if (redListSendButtonOwners.get(state.button) !== state) return;
    redListSendButtonOwners.delete(state.button);
    // Release only the captured busy button, never a replacement/new operation's button.
    if (document.getElementById(state.button.id) === state.button && document.getElementById('content') === state.root) {
      state.button.disabled = false;
      state.button.innerHTML = original;
    }
  };
  return true;
}

async function sendRedListDiscordMessage() {
  const state = redListSendContext();
  if (!state || !['current', 'history'].includes(state.tab)) return;
  const { studentId, studentName, yearMonth } = state.target || {};
  const data = state.tab === 'history' ? historyRedListData : currentRedListData;
  if (typeof studentId !== 'string' || !studentId || !/^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/.test(yearMonth || '') ||
      !data.some(row => row.student_id === studentId && row.year_month === yearMonth)) return;
  const content = document.getElementById('redlist-discord-modal-content').value.trim();
  if (!content) { showNotification('メッセージを入力してください', 'error'); return; }
  const messageId = redListSendSelection(document.getElementById('redlist-discord-modal-select').value, redListMessages);
  const senderId = redListSendSelection(document.getElementById('redlist-discord-sender-select').value, redListSenders);
  if (messageId === undefined || senderId === undefined) { showNotification('メッセージまたは送信者を選び直してください', 'error'); return; }
  if (!beginRedListSend(state, JSON.stringify(['send', studentId, yearMonth]))) return;
  try {
    const res = await axios.post(`${API_BASE}/api/red-list/discord/send`, {
      studentId, yearMonth, studentName, messageId,
      messageContent: messageId ? undefined : content, senderId
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Discord send rejected');
    showNotification(`${escapeHtml(String(studentName || studentId))} 様に Discord メッセージを送信しました`, 'success');
    // The server updates red_list, not historical snapshots. Match the exact month.
    const entry = currentRedListData.find(row => row.student_id === studentId && row.year_month === yearMonth);
    if (entry && res.data.assignedTo) entry.assigned_to = res.data.assignedTo;
    closeRedListDiscordModal();
    const closedTarget = _rlDiscordTarget;
    const refreshCurrent = () => state.viewCurrent() && _rlDiscordTarget === closedTarget;
    await fetchRedListDiscordLogs(yearMonth, {current:refreshCurrent});
    if (!refreshCurrent()) return;
    if (state.tab === 'current') renderRedListCurrentList();
    else renderRedListHistoryList();
  } catch {
    if (!state.current()) return;
    console.error('Discord send failed');
    showNotification('送信に失敗しました', 'error');
  } finally { state.finish(); }
}

// ═══════════════════════════════════════════════════════════════
//  送信メッセージ管理タブ
// ═══════════════════════════════════════════════════════════════

async function loadRedListMessages(silent = false) {
  const state = beginRedListRead('messages', ['redlist-messages-loading', 'redlist-messages-content']);
  if (!state || currentPage !== 'red-list') return false;
  const loadingEl = document.getElementById('redlist-messages-loading');
  const contentEl = document.getElementById('redlist-messages-content');
  if (!silent && loadingEl) loadingEl.classList.remove('hidden');

  try {
    const res = await axios.get(`${API_BASE}/api/red-list/messages`, {
      headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!state.current()) return false;
    if (res.data.success) {
      redListMessages = res.data.data;
      if (!silent || currentRedListTab === 'messages') renderRedListMessages();
      return true;
    }
    return false;
  } catch {
    if (!state.current()) return false;
    console.error('Red list messages load failed');
    if (!silent && contentEl) {
      contentEl.innerHTML = '<div class="text-center py-8 text-red-600">読み込みに失敗しました</div>';
    }
    return false;
  } finally {
    if (state.current() && loadingEl) loadingEl.classList.add('hidden');
  }
}

function renderRedListMessages() {
  const contentEl = document.getElementById('redlist-messages-content');
  if (!contentEl) return;

  if (redListMessages.length === 0) {
    contentEl.innerHTML = `
      <div class="text-center py-12 text-gray-500">
        <i class="fab fa-discord text-5xl text-indigo-200 mb-4"></i>
        <p class="text-lg font-medium">送信メッセージがありません</p>
        <p class="text-sm mt-1">「新規作成」ボタンからテンプレートを追加してください</p>
      </div>`;
    return;
  }

  contentEl.innerHTML = redListMessages.map(m => {
    const created = new Date(m.created_at).toLocaleDateString('ja-JP',
      { timeZone: 'Asia/Tokyo', year:'numeric', month:'numeric', day:'numeric' });
    const imgBadge = m.has_image
      ? `<span class="inline-flex items-center text-xs text-indigo-500 bg-indigo-50 border border-indigo-200 rounded px-1.5 py-0.5 ml-2"><i class="fas fa-image mr-1"></i>画像あり</span>`
      : '';
    return `
      <div class="border border-gray-200 rounded-lg p-4 mb-3 hover:border-indigo-300 transition">
        <div class="flex justify-between items-start">
          <div class="flex-1 min-w-0 mr-4">
            <div class="flex items-center flex-wrap gap-1">
              <h4 class="font-semibold text-gray-800 text-sm">${escapeHtml(m.title)}</h4>
              ${imgBadge}
            </div>
            <p class="text-xs text-gray-400 mt-0.5">${created} 作成 ／ ${escapeHtml(String(m.created_by || '-'))}</p>
            <p class="text-sm text-gray-600 mt-2 whitespace-pre-wrap line-clamp-3">${escapeHtml(m.content)}</p>
          </div>
          <div class="flex space-x-2 flex-shrink-0">
            <button data-red-test-action="open" data-red-test-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}"
                    class="text-green-600 hover:text-green-800 text-sm px-2 py-1 rounded border border-green-200 hover:bg-green-50 transition"
                    title="テスト送信">
              <i class="fas fa-flask"></i>
            </button>
            <button data-red-prepare-action="message-edit" data-red-prepare-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}"
                    class="text-indigo-600 hover:text-indigo-800 text-sm px-2 py-1 rounded border border-indigo-200 hover:bg-indigo-50 transition">
              <i class="fas fa-edit"></i>
            </button>
            <button data-red-delete-action="message" data-red-delete-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}"
                    class="text-red-500 hover:text-red-700 text-sm px-2 py-1 rounded border border-red-200 hover:bg-red-50 transition">
              <i class="fas fa-trash"></i>
            </button>
          </div>
        </div>
      </div>`;
  }).join('');
}

// ═══════════════════════════════════════════════════════════════
//  メッセージ編集モーダル
// ═══════════════════════════════════════════════════════════════

function openRedListMessageModal(id = null) {
  if (typeof invalidateRedListSaveView === 'function') invalidateRedListSaveView(document.getElementById('redlist-msg-edit-modal'));
  clearRedListAuthenticatedImage(document.getElementById('redlist-msg-edit-img-preview'), document.getElementById('redlist-msg-edit-img-current'));
  document.getElementById('redlist-msg-edit-id').value = id || '';
  document.getElementById('redlist-msg-edit-name').value = '';
  document.getElementById('redlist-msg-edit-content').value = '';
  document.getElementById('redlist-msg-edit-title').textContent =
    id ? 'メッセージ編集' : 'メッセージ作成';
  // 画像フィールドをリセット
  document.getElementById('redlist-msg-edit-image').value = '';
  document.getElementById('redlist-msg-edit-remove-image').value = 'false';
  document.getElementById('redlist-msg-edit-img-new-wrap').classList.add('hidden');
  document.getElementById('redlist-msg-edit-img-current').classList.add('hidden');

  if (id) {
    const msg = redListMessages.find(m => m.id === id);
    if (msg) {
      document.getElementById('redlist-msg-edit-name').value    = msg.title;
      document.getElementById('redlist-msg-edit-content').value = msg.content;
      // 既存画像がある場合はプレビュー表示
      if (msg.has_image) {
        const imgWrap    = document.getElementById('redlist-msg-edit-img-current');
        const imgPreview = document.getElementById('redlist-msg-edit-img-preview');
        loadRedListAuthenticatedImage(imgPreview, id, imgWrap);
      }
    }
  }

  document.getElementById('redlist-msg-edit-modal').classList.remove('hidden');
}

function closeRedListMessageModal() {
  if (typeof invalidateRedListSaveView === 'function') invalidateRedListSaveView(document.getElementById('redlist-msg-edit-modal'));
  clearRedListAuthenticatedImage(document.getElementById('redlist-msg-edit-img-preview'), document.getElementById('redlist-msg-edit-img-current'));
  document.getElementById('redlist-msg-edit-modal').classList.add('hidden');
}

/** 「既存画像を削除」ボタン */
function removeRedListMessageImage() {
  clearRedListAuthenticatedImage(document.getElementById('redlist-msg-edit-img-preview'), document.getElementById('redlist-msg-edit-img-current'));
  document.getElementById('redlist-msg-edit-remove-image').value = 'true';
  document.getElementById('redlist-msg-edit-img-current').classList.add('hidden');
}

/** ファイル選択時の新しい画像プレビュー */
function onRedListImageSelected(input) {
  const file    = input.files[0];
  const newWrap = document.getElementById('redlist-msg-edit-img-new-wrap');
  const newImg  = document.getElementById('redlist-msg-edit-img-new');
  if (file && file.size > 8 * 1024 * 1024) {
    input.value = '';
    newWrap.classList.add('hidden');
    newImg.src = '';
    showNotification('画像ファイルが大きすぎます（最大8MB）', 'error');
    return;
  }
  if (file) {
    const reader = new FileReader();
    reader.onload = (e) => {
      newImg.src = e.target.result;
      newWrap.classList.remove('hidden');
    };
    reader.readAsDataURL(file);
    // 新しい画像を追加するときは「削除」フラグをリセット
    document.getElementById('redlist-msg-edit-remove-image').value = 'false';
  } else {
    newWrap.classList.add('hidden');
    newImg.src = '';
  }
}

async function saveRedListMessage() {
  const saveState = beginRedListSave('msg');
  if (!saveState) return;
  try {
    const id          = document.getElementById('redlist-msg-edit-id').value;
    const title       = document.getElementById('redlist-msg-edit-name').value.trim();
    const content     = document.getElementById('redlist-msg-edit-content').value.trim();
    const imageFile   = document.getElementById('redlist-msg-edit-image').files[0];
    const removeImage = document.getElementById('redlist-msg-edit-remove-image').value === 'true';

    if (!title || !content) {
      showNotification('タイトルとメッセージ本文を入力してください', 'error');
      return;
    }

    // 画像あり または 削除フラグあり → multipart/form-data
    let res;
    if (imageFile || removeImage) {
      const formData = new FormData();
      formData.append('title',       title);
      formData.append('content',     content);
      if (imageFile) {
        formData.append('image', imageFile, imageFile.name);
      }
      if (removeImage) {
        formData.append('removeImage', 'true');
      }
      if (id) {
        res = await axios.put(`${API_BASE}/api/red-list/messages/${id}`,
          formData,
          { headers: { 'Authorization': `Bearer ${saveState.token}` } }
        );
      } else {
        res = await axios.post(`${API_BASE}/api/red-list/messages`,
          formData,
          { headers: { 'Authorization': `Bearer ${saveState.token}` } }
        );
      }
    } else {
      // テキストのみ → JSON
      if (id) {
        res = await axios.put(`${API_BASE}/api/red-list/messages/${id}`,
          { title, content },
          { headers: { 'Authorization': `Bearer ${saveState.token}` } }
        );
      } else {
        res = await axios.post(`${API_BASE}/api/red-list/messages`,
          { title, content },
          { headers: { 'Authorization': `Bearer ${saveState.token}` } }
        );
      }
    }

    if (!redListSaveResponseCurrent(saveState)) return;
    if (res.data.success) {
      showNotification(id ? 'メッセージを更新しました' : 'メッセージを作成しました', 'success');
      closeRedListMessageModal();
      await loadRedListMessages();
    } else {
      showNotification(res.data.error || '保存に失敗しました', 'error');
    }
  } catch (e) {
    if (!redListSaveResponseCurrent(saveState)) return;
    console.error('saveRedListMessage failed');
    showNotification('保存に失敗しました', 'error');
  } finally { finishRedListSave(saveState); }
}

async function deleteRedListMessage(id, button) {
  return runRedListDelete('message', id, button);
}

// ═══════════════════════════════════════════════════════════════
//  テスト送信モーダル
// ═══════════════════════════════════════════════════════════════

function openRedListTestSendModal(messageId, messageTitle) {
  const modal = document.getElementById('redlist-test-send-modal');
  modal.dataset.redListSendGeneration = String((Number(modal.dataset.redListSendGeneration) || 0) + 1);
  document.getElementById('redlist-test-send-message-id').value = messageId;
  document.getElementById('redlist-test-send-title').textContent = messageTitle;

  // 送信者ドロップダウンを最新状態で描画
  const sel = document.getElementById('redlist-test-send-sender-select');
  sel.innerHTML = '<option value="">送信者を選択しない</option>';
  redListSenders.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    opt.dataset.bookingUrl = s.booking_url;
    sel.appendChild(opt);
  });
  sel.value = '';
  document.getElementById('redlist-test-send-booking-url-wrap').classList.add('hidden');
  document.getElementById('redlist-test-send-booking-url-preview').textContent = '';

  document.getElementById('redlist-test-send-modal').classList.remove('hidden');
}

function closeRedListTestSendModal() {
  const modal = document.getElementById('redlist-test-send-modal');
  modal.dataset.redListSendGeneration = String((Number(modal.dataset.redListSendGeneration) || 0) + 1);
  document.getElementById('redlist-test-send-modal').classList.add('hidden');
  document.getElementById('redlist-test-send-message-id').value = '';
  document.getElementById('redlist-test-send-title').textContent = '';
  document.getElementById('redlist-test-send-sender-select').value = '';
  document.getElementById('redlist-test-send-booking-url-wrap').classList.add('hidden');
  document.getElementById('redlist-test-send-booking-url-preview').textContent = '';
}

function onRedListTestSendSenderChange() {
  const sel     = document.getElementById('redlist-test-send-sender-select');
  const opt     = sel.options[sel.selectedIndex];
  const urlWrap = document.getElementById('redlist-test-send-booking-url-wrap');
  const urlSpan = document.getElementById('redlist-test-send-booking-url-preview');
  if (opt && opt.dataset.bookingUrl) {
    urlSpan.textContent = opt.dataset.bookingUrl;
    urlWrap.classList.remove('hidden');
  } else {
    urlWrap.classList.add('hidden');
    urlSpan.textContent = '';
  }
}

async function executeRedListTestSend() {
  const state = redListSendContext(true);
  if (!state) return;
  const messageField = document.getElementById('redlist-test-send-message-id');
  const messageId = redListSendSelection(messageField.value, redListMessages);
  const senderId = redListSendSelection(document.getElementById('redlist-test-send-sender-select').value, redListSenders);
  if (!messageId || senderId === undefined) { showNotification('メッセージまたは送信者を選び直してください', 'error'); return; }
  if (!beginRedListSend(state, JSON.stringify(['test', messageId, senderId]))) return;
  const current = () => state.current() && messageField.value === String(messageId);
  try {
    const res = await axios.post(`${API_BASE}/api/red-list/discord/test-send`, {
      messageId, senderId
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Discord test rejected');
    showNotification('テスト送信が完了しました ✓', 'success');
    closeRedListTestSendModal();
  } catch {
    if (!current()) return;
    console.error('Discord test send failed');
    showNotification('テスト送信に失敗しました', 'error');
  } finally { state.finish(); }
}

// ═══════════════════════════════════════════════════════════════
//  送信者管理タブ
// ═══════════════════════════════════════════════════════════════

async function loadRedListSenders(silent = false) {
  const state = beginRedListRead('senders', ['redlist-senders-loading', 'redlist-senders-content']);
  if (!state || currentPage !== 'red-list') return false;
  const loadingEl = document.getElementById('redlist-senders-loading');
  const contentEl = document.getElementById('redlist-senders-content');
  if (!silent && loadingEl) loadingEl.classList.remove('hidden');

  try {
    const res = await axios.get(`${API_BASE}/api/red-list/senders`, {
      headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!state.current()) return false;
    if (res.data.success) {
      redListSenders = res.data.data;
      if (!silent || currentRedListTab === 'senders') renderRedListSenders();
      return true;
    }
    return false;
  } catch {
    if (!state.current()) return false;
    console.error('Red list senders load failed');
    if (!silent && contentEl) {
      contentEl.innerHTML = '<div class="text-center py-8 text-red-600">読み込みに失敗しました</div>';
    }
    return false;
  } finally {
    if (state.current() && loadingEl) loadingEl.classList.add('hidden');
  }
}

function redListSafeBookingUrl(value) {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol); } catch { return false; }
}

function renderRedListSenders() {
  const contentEl = document.getElementById('redlist-senders-content');
  if (!contentEl) return;

  if (redListSenders.length === 0) {
    contentEl.innerHTML = `
      <div class="text-center py-12 text-gray-500">
        <i class="fas fa-user-tie text-5xl text-indigo-200 mb-4"></i>
        <p class="text-lg font-medium">送信者が登録されていません</p>
        <p class="text-sm mt-1">「新規追加」ボタンから送信者を追加してください</p>
      </div>`;
    return;
  }

  contentEl.innerHTML = redListSenders.map(s => {
    const updated = new Date(s.updated_at).toLocaleDateString('ja-JP',
      { timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric' });
    return `
      <div class="border border-gray-200 rounded-lg p-4 mb-3 hover:border-indigo-300 transition">
        <div class="flex justify-between items-start">
          <div class="flex-1 min-w-0 mr-4">
            <div class="flex items-center gap-2">
              <i class="fas fa-user-tie text-indigo-400"></i>
              <h4 class="font-semibold text-gray-800 text-sm">${escapeHtml(s.name)}</h4>
            </div>
            <div class="flex items-center gap-1 mt-1">
              <i class="fas fa-calendar-check text-green-400 text-xs"></i>
              <a ${redListSafeBookingUrl(s.booking_url) ? `href="${escapeHtml(s.booking_url).replace(/"/g, '&quot;')}"` : ''} target="_blank" rel="noopener"
                 class="text-xs text-indigo-600 hover:underline break-all">${escapeHtml(s.booking_url)}</a>
            </div>
            <p class="text-xs text-gray-400 mt-1">最終更新: ${updated} ／ ${escapeHtml(String(s.created_by || '-'))}</p>
          </div>
          <div class="flex space-x-2 flex-shrink-0">
            <button data-red-prepare-action="sender-edit" data-red-prepare-id="${escapeHtml(String(s.id)).replace(/"/g, '&quot;')}"
                    class="text-indigo-600 hover:text-indigo-800 text-sm px-2 py-1 rounded border border-indigo-200 hover:bg-indigo-50 transition">
              <i class="fas fa-edit"></i>
            </button>
            <button data-red-delete-action="sender" data-red-delete-id="${escapeHtml(String(s.id)).replace(/"/g, '&quot;')}"
                    class="text-red-500 hover:text-red-700 text-sm px-2 py-1 rounded border border-red-200 hover:bg-red-50 transition">
              <i class="fas fa-trash"></i>
            </button>
          </div>
        </div>
      </div>`;
  }).join('');
}

function openRedListSenderModal(id = null) {
  if (typeof invalidateRedListSaveView === 'function') invalidateRedListSaveView(document.getElementById('redlist-sender-edit-modal'));
  document.getElementById('redlist-sender-edit-id').value = id || '';
  document.getElementById('redlist-sender-edit-name').value = '';
  document.getElementById('redlist-sender-edit-url').value = '';
  document.getElementById('redlist-sender-edit-title').textContent =
    id ? '送信者編集' : '送信者追加';

  if (id) {
    const sender = redListSenders.find(s => s.id === id);
    if (sender) {
      document.getElementById('redlist-sender-edit-name').value = sender.name;
      document.getElementById('redlist-sender-edit-url').value  = sender.booking_url;
    }
  }

  document.getElementById('redlist-sender-edit-modal').classList.remove('hidden');
}

function closeRedListSenderModal() {
  if (typeof invalidateRedListSaveView === 'function') invalidateRedListSaveView(document.getElementById('redlist-sender-edit-modal'));
  document.getElementById('redlist-sender-edit-modal').classList.add('hidden');
}

async function saveRedListSender() {
  const saveState = beginRedListSave('sender');
  if (!saveState) return;
  try {
    const id          = document.getElementById('redlist-sender-edit-id').value;
    const name        = document.getElementById('redlist-sender-edit-name').value.trim();
    const booking_url = document.getElementById('redlist-sender-edit-url').value.trim();

    if (!name || !booking_url) {
      showNotification('送信者名と予約URLを入力してください', 'error');
      return;
    }

    if (!redListSafeBookingUrl(booking_url)) {
      showNotification('予約URLはhttpまたはhttpsのURLを入力してください', 'error');
      return;
    }

    let res;
    if (id) {
      res = await axios.put(`${API_BASE}/api/red-list/senders/${id}`,
        { name, booking_url },
        { headers: { 'Authorization': `Bearer ${saveState.token}` } }
      );
    } else {
      res = await axios.post(`${API_BASE}/api/red-list/senders`,
        { name, booking_url },
        { headers: { 'Authorization': `Bearer ${saveState.token}` } }
      );
    }

    if (!redListSaveResponseCurrent(saveState)) return;
    if (res.data.success) {
      showNotification(id ? '送信者を更新しました' : '送信者を追加しました', 'success');
      closeRedListSenderModal();
      await loadRedListSenders();
    } else {
      showNotification(res.data.error || '保存に失敗しました', 'error');
    }
  } catch (e) {
    if (!redListSaveResponseCurrent(saveState)) return;
    console.error('saveRedListSender failed');
    showNotification('保存に失敗しました', 'error');
  } finally { finishRedListSave(saveState); }
}

async function deleteRedListSender(id, button) {
  return runRedListDelete('sender', id, button);
}

// ============================================================
// 引き継ぎ管理ページ
// ============================================================

// State
let handoverStudents = [];
let handoverTutorSidebar = [];
let handoverFilterAssigned = 'all';   // 担当Tutor filter
let handoverFilterHandover = 'all';   // 引き継ぎ先Tutor filter
let handoverSortColumn = 'student_id';
let handoverSortDirection = 'asc';

// 新規割り振りタブ用
let handoverActiveTab = 'handover';   // 'handover' | 'new'
let newAssignStudents = [];
let proAssignStudents = [];
let proAssignReadGeneration = 0;
let newAssignMonth = 'next';          // 'current' | 'next'
let newAssignTargetMonth = '';
let newAssignFilterAssigned = 'all';
let newAssignFilterHandover = 'all';
let newAssignSortColumn = 'lesson_start_date';
let newAssignSortDirection = 'asc';

async function exportHandoverToSheet() {
  const btn = document.getElementById('handover-export-btn');
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>書き出し中...';
  }

  try {
    const res = await axios.post(
      `${API_BASE}/api/handover/export`,
      {},
      { headers: { 'Authorization': `Bearer ${sessionToken}` } }
    );

    if (res.data.success) {
      // 成功: URLを開く確認ダイアログ
      const url = res.data.spreadsheetUrl;
      showNotification(
        `スプレッドシートに書き出しました (${res.data.sheetCount}シート)`,
        'success'
      );
      // 少し待ってから新しいタブで開く
      setTimeout(() => {
        if (confirm(`スプレッドシートを開きますか？\n出力ラベル: ${res.data.exportLabel}`)) {
          window.open(url, '_blank');
        }
      }, 300);
    } else {
      showNotification(res.data.error || 'スプレッドシートの作成に失敗しました', 'error');
    }
  } catch (error) {
    console.error('[Handover Export] Error:', error);
    const msg = error.response?.data?.error || 'スプレッドシートの作成に失敗しました';
    showNotification(msg, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = '<i class="fas fa-file-spreadsheet mr-1"></i>スプレッドシート出力';
    }
  }
}

async function renderHandoverPage() {
  // Role check: leader+ only
  if (!currentUser || (currentUser.role !== 'admin' && currentUser.role !== 'leader')) {
    const content = document.getElementById('content');
    content.innerHTML = `
      <div class="flex flex-col items-center justify-center py-20 text-center">
        <i class="fas fa-lock text-6xl text-red-400 mb-4"></i>
        <h2 class="text-2xl font-bold text-gray-700 mb-2">アクセス権限がありません</h2>
        <p class="text-gray-500 mb-6">このページはリーダー以上のみ閲覧できます。</p>
        <button data-handover-read-action="back-today" class="px-6 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition">
          <i class="fas fa-home mr-2"></i>ホームに戻る
        </button>
      </div>`;
    return;
  }

  const content = document.getElementById('content');
  content.innerHTML = `
    <div class="flex items-center justify-center py-10 text-gray-500">
      <i class="fas fa-spinner fa-spin mr-2"></i>読み込み中...
    </div>`;

  try {
    const [studentsRes, sidebarRes, newAssignRes] = await Promise.all([
      axios.get(`${API_BASE}/api/handover/students`, {
        headers: { 'Authorization': `Bearer ${sessionToken}` }
      }),
      axios.get(`${API_BASE}/api/handover/tutor-sidebar`, {
        headers: { 'Authorization': `Bearer ${sessionToken}` }
      }),
      axios.get(`${API_BASE}/api/handover/new-assignments`, {
        params: { month: newAssignMonth },
        headers: { 'Authorization': `Bearer ${sessionToken}` }
      })
    ]);

    handoverStudents     = studentsRes.data.data    || [];
    handoverTutorSidebar = sidebarRes.data.data     || [];
    newAssignStudents    = newAssignRes.data.data    || [];
    newAssignTargetMonth = newAssignRes.data.target_month || newAssignRes.data.next_month || '';

  } catch (e) {
    console.error('[Handover] Error loading data:', e);
    content.innerHTML = `
      <div class="text-center py-20 text-red-500">
        <i class="fas fa-exclamation-circle text-4xl mb-3"></i>
        <p>データの読み込みに失敗しました。</p>
        <button data-handover-read-action="reload" class="mt-4 px-4 py-2 bg-red-600 text-white rounded-lg">再試行</button>
      </div>`;
    return;
  }

  _renderHandoverLayout();
  if (handoverActiveTab === 'pro') handoverSwitchTab('pro');
}

function _renderHandoverLayout() {
  const content = document.getElementById('content');
  const assignableNotionNames = new Set(
    handoverTutorSidebar.map(tutor => tutor.notion_name).filter(Boolean)
  );
  const assignableTutorNames = new Set(
    handoverTutorSidebar.map(tutor => tutor.tutor_name).filter(Boolean)
  );

  content.innerHTML = `
    <div class="flex gap-4 items-start">
      <!-- Main content (左) -->
      <div class="flex-1 min-w-0">
        <!-- Header card -->
        <div class="bg-white rounded-lg shadow-md p-5 mb-4">
          <div class="flex flex-wrap items-center justify-between gap-3 mb-4">
            <h2 class="text-xl font-bold text-gray-800">
              <i class="fas fa-exchange-alt mr-2 text-blue-600"></i>引き継ぎ管理
            </h2>
            <div class="flex items-center gap-2">
              <button onclick="exportHandoverToSheet()" id="handover-export-btn"
                      class="px-3 py-1.5 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 transition text-sm">
                <i class="fas fa-file-spreadsheet mr-1"></i>スプレッドシート出力
              </button>
              <button data-handover-read-action="reload" class="px-3 py-1.5 bg-green-600 text-white rounded-lg hover:bg-green-700 transition text-sm">
                <i class="fas fa-sync-alt mr-1"></i>更新
              </button>
            </div>
          </div>

          <!-- Tabs -->
          <div class="flex gap-2 mb-4 border-b border-gray-200">
            <button
              id="handover-tab-handover"
              data-handover-read-action="tab" data-handover-tab="handover"
              class="px-4 py-2 text-sm font-semibold rounded-t-lg transition border-b-2 ${handoverActiveTab === 'handover' ? 'border-blue-600 text-blue-700 bg-blue-50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}">
              <i class="fas fa-exchange-alt mr-1"></i>引き継ぎ管理
            </button>
            <button
              id="handover-tab-new"
              data-handover-read-action="tab" data-handover-tab="new"
              class="px-4 py-2 text-sm font-semibold rounded-t-lg transition border-b-2 ${handoverActiveTab === 'new' ? 'border-orange-500 text-orange-700 bg-orange-50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'}">
              <i class="fas fa-user-plus mr-1"></i>新規割り振り
              ${newAssignStudents.length > 0 ? `<span class="ml-1 inline-block px-1.5 py-0.5 rounded-full text-xs font-bold bg-orange-500 text-white">${newAssignStudents.length}</span>` : ''}
            </button>
            <button id="handover-tab-pro" data-handover-read-action="tab" data-handover-tab="pro" class="px-4 py-2 text-sm font-semibold text-purple-700">PROプラン割り振り</button>
          </div>

          <!-- Filters (引き継ぎ管理タブ) -->
          <div id="handover-filters-handover" class="${handoverActiveTab === 'handover' ? '' : 'hidden'}">
            <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label class="block text-xs font-semibold text-gray-600 mb-1">
                  <i class="fas fa-filter mr-1"></i>担当Tutor 絞り込み
                </label>
                <select id="handover-filter-assigned" data-handover-read-filter="handover"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500">
                  <option value="all">すべて</option>
                  ${[...new Set(handoverStudents.map(s => s.homeroom_tutor).filter(t => t && assignableNotionNames.has(t)))].sort().map(t => `<option value="${escapeHtml(t).replace(/"/g, '&quot;')}" ${handoverFilterAssigned === t ? 'selected' : ''}>${escapeHtml(getTutorDisplayName(t))}</option>`).join('')}
                </select>
              </div>
              <div>
                <label class="block text-xs font-semibold text-gray-600 mb-1">
                  <i class="fas fa-filter mr-1"></i>引き継ぎ先Tutor 絞り込み
                </label>
                <select id="handover-filter-handover" data-handover-read-filter="handover"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500">
                  <option value="all">すべて</option>
                  <option value="__empty__" ${handoverFilterHandover === '__empty__' ? 'selected' : ''}>未設定</option>
                  ${[...new Set(handoverStudents.map(s => s.handover_tutor_name).filter(t => t && assignableTutorNames.has(t)))].sort().map(t => `<option value="${escapeHtml(t).replace(/"/g, '&quot;')}" ${handoverFilterHandover === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
                </select>
              </div>
            </div>
          </div>

          <!-- Filters (新規割り振りタブ) -->
          <div id="handover-filters-new" class="${handoverActiveTab === 'new' ? '' : 'hidden'}">
            <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label class="block text-xs font-semibold text-gray-600 mb-1">
                  <i class="fas fa-calendar-alt mr-1"></i>対象開始月
                </label>
                <select id="new-assign-month" data-handover-read-filter="month"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-500">
                  <option value="current" ${newAssignMonth === 'current' ? 'selected' : ''}>今月</option>
                  <option value="next" ${newAssignMonth === 'next' ? 'selected' : ''}>来月</option>
                </select>
              </div>
              <div>
                <label class="block text-xs font-semibold text-gray-600 mb-1">
                  <i class="fas fa-filter mr-1"></i>担当Tutor 絞り込み
                </label>
                <select id="new-assign-filter-assigned" data-handover-read-filter="new"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-500">
                  <option value="all">すべて</option>
                  ${[...new Set(newAssignStudents.map(s => s.homeroom_tutor).filter(t => t && assignableNotionNames.has(t)))].sort().map(t => `<option value="${escapeHtml(t).replace(/"/g, '&quot;')}" ${newAssignFilterAssigned === t ? 'selected' : ''}>${escapeHtml(getTutorDisplayName(t))}</option>`).join('')}
                </select>
              </div>
              <div>
                <label class="block text-xs font-semibold text-gray-600 mb-1">
                  <i class="fas fa-filter mr-1"></i>引き継ぎ先Tutor 絞り込み
                </label>
                <select id="new-assign-filter-handover" data-handover-read-filter="new"
                  class="w-full px-3 py-2 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-500">
                  <option value="all">すべて</option>
                  <option value="__empty__" ${newAssignFilterHandover === '__empty__' ? 'selected' : ''}>未設定</option>
                  ${[...new Set(newAssignStudents.map(s => s.handover_tutor_name).filter(t => t && assignableTutorNames.has(t)))].sort().map(t => `<option value="${escapeHtml(t).replace(/"/g, '&quot;')}" ${newAssignFilterHandover === t ? 'selected' : ''}>${escapeHtml(t)}</option>`).join('')}
                </select>
              </div>
            </div>
          </div>
        </div>

        <!-- Table card -->
        <div class="bg-white rounded-lg shadow-md overflow-hidden">
          <div class="overflow-x-auto">
            <!-- 引き継ぎ管理テーブル -->
            <table id="handover-table" class="w-full text-sm ${handoverActiveTab === 'handover' ? '' : 'hidden'}">
              <thead class="bg-gray-50 border-b border-gray-200">
                <tr>
                  ${_handoverTh('student_id', '学籍番号')}
                  ${_handoverTh('name', '生徒名')}
                  ${_handoverTh('lesson_progress', 'レッスン進捗')}
                  ${_handoverTh('homeroom_tutor', '担当Tutor')}
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">継続月数</th>
                  ${_handoverTh('expected_progress', '予想進捗')}
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">予想セクション</th>
                  <th class="px-4 py-3 text-left font-semibold text-gray-700" style="min-width:160px">引き継ぎ先Tutor</th>
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">リンク</th>
                </tr>
              </thead>
              <tbody id="handover-table-body">
                ${_renderHandoverRows()}
              </tbody>
            </table>
            <table id="pro-assign-table" class="w-full text-sm ${handoverActiveTab === 'pro' ? '' : 'hidden'}">
              <thead class="bg-purple-50"><tr>
                ${['学籍番号', '生徒名', 'レッスン進捗', '担当Tutor', '継続月数', '希望カリキュラム', '引き継ぎ先Tutor', 'リンク'].map(label => `<th class="px-4 py-3 text-left whitespace-nowrap">${label}</th>`).join('')}
              </tr></thead>
              <tbody id="pro-assign-table-body"><tr><td colspan="8" class="p-6 text-center">タブを選択して読み込んでください</td></tr></tbody>
            </table>
            <!-- 新規割り振りテーブル -->
            <table id="new-assign-table" class="w-full text-sm ${handoverActiveTab === 'new' ? '' : 'hidden'}">
              <thead class="bg-orange-50 border-b border-orange-200">
                <tr>
                  ${_newAssignTh('lesson_start_date', 'レッスン開始月')}
                  ${_newAssignTh('student_id', '学籍番号')}
                  ${_newAssignTh('name', '生徒名')}
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">契約プラン</th>
                  <th class="px-4 py-3 text-center font-semibold text-gray-700 whitespace-nowrap">テキスト種別</th>
                  ${_newAssignTh('lesson_progress', 'レッスン進捗')}
                  ${_newAssignTh('homeroom_tutor', '担当Tutor')}
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">継続月数</th>
                  ${_newAssignTh('expected_progress', '予想進捗')}
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">予想セクション</th>
                  <th class="px-4 py-3 text-left font-semibold text-gray-700" style="min-width:160px">引き継ぎ先Tutor</th>
                  <th class="px-4 py-3 text-left font-semibold text-gray-700">リンク</th>
                </tr>
              </thead>
              <tbody id="new-assign-table-body">
                ${_renderNewAssignRows()}
              </tbody>
            </table>
          </div>
          <div id="handover-count-footer" class="px-4 py-2 bg-gray-50 border-t text-xs text-gray-500">
            ${handoverActiveTab === 'handover' ? _handoverCountLabel() : _newAssignCountLabel()}
          </div>
        </div>
      </div>

      <!-- Sidebar (右) -->
      <div class="w-64 flex-shrink-0">
        <div class="bg-white rounded-lg shadow-md p-4 sticky top-4">
          <h3 class="text-base font-bold text-gray-800 mb-3">
            <i class="fas fa-users mr-2 text-purple-600"></i>Tutor 引き継ぎ可能人数
          </h3>
          <p class="text-xs text-gray-500 mb-3">残り受け入れ可能数 − アクティブ生徒数 − 引き継ぎ予定数</p>
          <div class="space-y-2" id="handover-sidebar-list">
            ${_renderHandoverSidebar()}
          </div>
        </div>
      </div>
    </div>
  `;
}

function _handoverTh(col, label) {
  const isActive = handoverSortColumn === col;
  const icon = isActive
    ? (handoverSortDirection === 'asc' ? 'fa-sort-up text-blue-600' : 'fa-sort-down text-blue-600')
    : 'fa-sort text-gray-400';
  return `
    <th class="px-4 py-3 text-left font-semibold text-gray-700 cursor-pointer hover:bg-gray-100 transition"
        data-handover-read-action="sort" data-handover-column="${escapeHtml(col).replace(/"/g, '&quot;')}">
      ${label} <i class="fas ${icon} ml-1"></i>
    </th>`;
}

function _newAssignTh(col, label) {
  const isActive = newAssignSortColumn === col;
  const icon = isActive
    ? (newAssignSortDirection === 'asc' ? 'fa-sort-up text-orange-600' : 'fa-sort-down text-orange-600')
    : 'fa-sort text-gray-400';
  return `
    <th class="px-4 py-3 text-left font-semibold text-gray-700 cursor-pointer hover:bg-orange-100 transition"
        data-handover-read-action="sort-new" data-handover-column="${escapeHtml(col).replace(/"/g, '&quot;')}">
      ${label} <i class="fas ${icon} ml-1"></i>
    </th>`;
}

function _getHandoverFiltered() {
  let data = [...handoverStudents];

  if (handoverFilterAssigned !== 'all') {
    data = data.filter(s => s.homeroom_tutor === handoverFilterAssigned);
  }
  if (handoverFilterHandover === '__empty__') {
    data = data.filter(s => !s.handover_tutor_name);
  } else if (handoverFilterHandover !== 'all') {
    data = data.filter(s => s.handover_tutor_name === handoverFilterHandover);
  }

  // Sort
  data.sort((a, b) => {
    let va = a[handoverSortColumn];
    let vb = b[handoverSortColumn];

    if (handoverSortColumn === 'lesson_progress') {
      va = va == null ? -1 : parseInt(va, 10);
      vb = vb == null ? -1 : parseInt(vb, 10);
      return handoverSortDirection === 'asc' ? va - vb : vb - va;
    }
    if (handoverSortColumn === 'expected_progress') {
      // PROプランは lesson_progress=null → 計算不可、-1 扱い
      const isProA = a.contract_plan === 'PROプラン';
      const isProB = b.contract_plan === 'PROプラン';
      va = isProA || a.lesson_progress == null ? -1 : parseInt(a.lesson_progress, 10) + (a.remaining_lessons || 0);
      vb = isProB || b.lesson_progress == null ? -1 : parseInt(b.lesson_progress, 10) + (b.remaining_lessons || 0);
      return handoverSortDirection === 'asc' ? va - vb : vb - va;
    }
    if (handoverSortColumn === 'student_id') {
      va = va == null ? '' : String(va);
      vb = vb == null ? '' : String(vb);
    } else {
      va = va == null ? '' : String(va).toLowerCase();
      vb = vb == null ? '' : String(vb).toLowerCase();
    }
    if (va < vb) return handoverSortDirection === 'asc' ? -1 : 1;
    if (va > vb) return handoverSortDirection === 'asc' ? 1 : -1;
    return 0;
  });

  return data;
}

function _renderHandoverRows(overrideData, view = 'handover') {
  const data = overrideData || _getHandoverFiltered();
  if (data.length === 0) {
    return `<tr><td colspan="${view === 'pro' ? 8 : 9}" class="px-4 py-8 text-center text-gray-400">
      <i class="fas fa-inbox text-3xl mb-2"></i><p>対象生徒がいません</p>
    </td></tr>`;
  }

  // Build tutor name list for dropdown (tutor_name column)
  const tutorOptions = handoverTutorSidebar
    .map(t => `<option value="${studentDisplayAttribute(t.tutor_name)}">${escapeHtml(t.tutor_name)}</option>`)
    .join('');

  return data.map(s => {
    const isPro      = s.contract_plan === 'PROプラン';
    const progress   = (s.lesson_progress != null && !isPro) ? parseInt(s.lesson_progress, 10) : null;
    const badge      = _handoverProgressBadge(progress, isPro);
    const remaining  = s.remaining_lessons || 0;

    // 予想進捗: PROプランはそのまま表示なし、それ以外は progress + remaining_lessons
    let expectedProgress = null;
    let expectedBadge = '';
    if (!isPro && progress != null) {
      expectedProgress = progress + remaining;
      expectedBadge = _handoverProgressBadge(expectedProgress, false);
    }

    const continuedMonthsBadge = _handoverContinuedMonthsBadge(s.lesson_start_date, s.suspension_months);
    const assignedDisplay = getTutorDisplayName(s.homeroom_tutor) || s.homeroom_tutor || '-';
    const notionUrl = studentDisplayLink(s.notion_url);
    const discordUrl = studentDisplayLink(s.discord_url);
    const notionLink  = notionUrl
      ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-blue-600 hover:underline mr-2" title="${s.customer_link_mode ? '顧客管理' : 'Notion'}"><i class="fas fa-external-link-alt"></i> ${s.customer_link_mode ? '顧客管理' : 'Notion'}</a>`
      : `<span class="text-gray-300 mr-2">${s.customer_link_mode ? '顧客管理' : 'Notion'}</span>`;
    const discordLink = discordUrl
      ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-indigo-600 hover:underline" title="Discord"><i class="fab fa-discord"></i> Discord</a>`
      : `<span class="text-gray-300">Discord</span>`;

    const currentHandover = s.handover_tutor_name || '';

    // 予想進捗の表示文字列
    const expectedProgressDisplay = isPro
      ? '<span class="text-gray-400 text-xs">Pro</span>'
      : (expectedProgress != null
          ? `<span class="font-semibold text-gray-700">${expectedProgress}</span><span class="text-gray-400 text-xs ml-1">(+${remaining})</span>${expectedBadge}`
          : '<span class="text-gray-400 text-xs">-</span>');

    // 予想セクション表示
    const expectedSectionDisplay = isPro
      ? _handoverProgressBadge(null, true)
      : (expectedProgress != null ? expectedBadge : '<span class="text-gray-400 text-xs">-</span>');

    return `
      <tr class="border-b border-gray-100 hover:bg-gray-50 transition">
        <td class="px-4 py-3 text-gray-600 font-mono text-xs">${escapeHtml(s.student_id || '-')}</td>
        <td class="px-4 py-3 font-medium text-gray-800">${escapeHtml(s.name || '-')}</td>
        <td class="px-4 py-3 text-center">
          ${isPro
            ? '<span class="inline-block px-1.5 py-0.5 rounded text-xs font-bold bg-purple-100 text-purple-700">Pro</span>'
            : `<span class="font-semibold text-gray-700">${progress != null ? progress : '-'}</span>${badge}`
          }
        </td>
        <td class="px-4 py-3 text-gray-700">${escapeHtml(assignedDisplay)}</td>
        <td class="px-4 py-3">${continuedMonthsBadge}</td>
        ${view === 'pro' ? `<td class="px-4 py-3"><div class="w-56 max-h-28 overflow-y-auto whitespace-normal break-words" tabindex="0" aria-label="希望カリキュラム">${(s.desired_curricula || []).map(text => `<div>${escapeHtml(text)}</div>`).join('') || '<span class="text-gray-400">未回答</span>'}</div></td>` : `<td class="px-4 py-3 text-center">${expectedProgressDisplay}</td><td class="px-4 py-3 text-center">${expectedSectionDisplay}</td>`}
        <td class="px-4 py-3">
          <select
            class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-blue-500 bg-white"
            data-handover-entry="assignment" data-handover-entry-view="${view}" data-handover-entry-id="${studentDisplayAttribute(s.student_id)}" ${view === 'pro' && s.can_assign === false ? 'disabled title="中央管理の生徒情報同期が必要です"' : ''}
          >
            <option value="">— 未設定 —</option>
            ${tutorOptions.replace(
              `value="${studentDisplayAttribute(currentHandover)}"`,
              `value="${studentDisplayAttribute(currentHandover)}" selected`
            )}
          </select>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-xs">
          <div class="flex items-center gap-2">
            ${notionLink}${discordLink}
            <button
              data-handover-entry="copy" data-handover-entry-view="${view}" data-handover-entry-id="${studentDisplayAttribute(s.student_id)}"
              class="ml-1 inline-flex items-center gap-1 px-2 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-600 hover:text-gray-800 transition text-xs font-medium"
              title="コピー"
            >
              <i class="fas fa-copy"></i>
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');
}

// ── Copy info ──
function handoverEntryStudent(control) {
  if (!control || control.disabled || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) ||
      currentPage !== 'handover' || !document.getElementById('content')?.contains(control)) return null;
  const view = control.dataset.handoverEntryView;
  if (!['handover', 'new', 'pro'].includes(view) || view !== handoverActiveTab) return null;
  const data = view === 'pro' ? proAssignStudents : view === 'handover' ? _getHandoverFiltered() : _getNewAssignFiltered();
  return data.find(student => String(student.student_id) === control.dataset.handoverEntryId) || null;
}
function handleHandoverEntryClick(event) {
  const control = event.target?.closest?.('button[data-handover-entry="copy"]');
  const student = handoverEntryStudent(control);
  if (student) return handoverCopyInfo(student.name || '', student.notion_url || '', student.discord_url || '', student.customer_link_mode);
}
function handleHandoverEntryChange(event) {
  const control = event.target?.closest?.('select[data-handover-entry="assignment"]');
  const student = handoverEntryStudent(control);
  if (!student || (control.value !== '' && !handoverTutorSidebar.some(tutor => tutor.tutor_name === control.value))) return;
  if (control.dataset.handoverEntryView === 'pro') return saveHandoverAssignment(student.student_id, control.value, 'pro', control);
  return control.dataset.handoverEntryView === 'handover'
    ? handoverUpdateAssignment(student.student_id, control.value, control)
    : newAssignUpdateAssignment(student.student_id, control.value, control);
}

document.addEventListener('click', handleHandoverEntryClick);
document.addEventListener('change', handleHandoverEntryChange);

function handoverCopyInfo(name, notionUrl, discordUrl, customerMode = false) {
  const lines = [
    `生徒名：${name ? name + '様' : ''}`,
    `${customerMode ? '顧客管理' : 'Notion'}リンク：${notionUrl || ''}`,
    `Discordリンク：${discordUrl || ''}`,
  ];
  const text = lines.join('\n');
  navigator.clipboard.writeText(text).then(() => {
    showNotification('クリップボードにコピーしました', 'success');
  }).catch(() => {
    // fallback for older browsers
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    try {
      document.execCommand('copy');
      showNotification('クリップボードにコピーしました', 'success');
    } catch (_) {
      showNotification('コピーに失敗しました', 'error');
    }
    document.body.removeChild(ta);
  });
}

// isPro=true のとき progress に関わらず Pro バッジを返す
// progress=null かつ isPro=false のとき空文字を返す
function _handoverProgressBadge(progress, isPro) {
  let label, cls;
  if (isPro) {
    label = 'Pro'; cls = 'bg-purple-100 text-purple-700';
  } else if (progress == null) {
    return '';
  } else if (progress <= 9)  {
    label = 'C';   cls = 'bg-gray-200 text-gray-700';
  } else if (progress <= 18) {
    label = 'B';   cls = 'bg-blue-100 text-blue-700';
  } else if (progress <= 28) {
    label = 'A';   cls = 'bg-green-100 text-green-700';
  } else {
    label = 'Pro'; cls = 'bg-purple-100 text-purple-700';
  }
  return `<span class="ml-1 inline-block px-1.5 py-0.5 rounded text-xs font-bold ${cls}">${label}</span>`;
}

function _handoverContinuedMonthsBadge(lessonStartDate, suspensionMonths) {
  const months = calculateContinuedMonths(lessonStartDate, suspensionMonths || 0);
  if (!months || months <= 0) return '<span class="text-gray-400 text-xs">-</span>';
  let cls;
  if (months < 3)       cls = 'bg-gray-100 text-gray-600';
  else if (months < 6)  cls = 'bg-blue-100 text-blue-700';
  else if (months < 12) cls = 'bg-green-100 text-green-700';
  else                  cls = 'bg-yellow-100 text-yellow-700';
  return `<span class="inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${cls}">${months}ヶ月</span>`;
}

function _handoverCountLabel() {
  const filtered = _getHandoverFiltered().length;
  const total    = handoverStudents.length;
  return `表示中: <strong>${filtered}</strong> / 全 <strong>${total}</strong> 件`;
}

function _newAssignCountLabel() {
  const filtered = _getNewAssignFiltered().length;
  const total    = newAssignStudents.length;
  const monthLabel = newAssignTargetMonth ? ` (${newAssignTargetMonth} 開始予定)` : '';
  return `表示中: <strong>${filtered}</strong> / 全 <strong>${total}</strong> 件${monthLabel}`;
}

function _renderHandoverSidebar() {
  if (!handoverTutorSidebar.length) {
    return '<p class="text-gray-400 text-xs">Tutorデータなし</p>';
  }

  return handoverTutorSidebar.map(t => {
    const available = t.available;
    let cls, icon;
    if (available == null)   { cls = 'text-gray-400'; icon = ''; }
    else if (available <= 0) { cls = 'text-red-600 font-bold'; icon = '<i class="fas fa-times-circle mr-1"></i>'; }
    else if (available <= 2) { cls = 'text-orange-500 font-semibold'; icon = '<i class="fas fa-exclamation-circle mr-1"></i>'; }
    else                     { cls = 'text-green-600 font-semibold'; icon = '<i class="fas fa-check-circle mr-1"></i>'; }

    const availStr = available != null ? available : '-';
    let detailParts = [];
    if (t.capacity != null) {
      detailParts.push(`容量${t.capacity}`);
      detailParts.push(`担当${t.active_count}`);
      if (t.to_count   > 0) detailParts.push(`<span class="text-red-400">受取-${t.to_count}</span>`);
      if (t.from_count > 0) detailParts.push(`<span class="text-green-500">送出+${t.from_count}</span>`);
    } else {
      detailParts.push('容量未設定');
      detailParts.push(`担当${t.active_count}`);
      if (t.to_count   > 0) detailParts.push(`<span class="text-red-400">受取-${t.to_count}</span>`);
      if (t.from_count > 0) detailParts.push(`<span class="text-green-500">送出+${t.from_count}</span>`);
    }
    var detailStr = `<span class="text-gray-400 text-xs">(${detailParts.join(' ')})</span>`;

    // 担当セクションバッジ
    const sectionBadgeMap = {
      'Pro': 'bg-purple-100 text-purple-700',
      'A':   'bg-green-100 text-green-700',
      'B':   'bg-blue-100 text-blue-700',
      'C':   'bg-gray-100 text-gray-600'
    };
    const sectionBadge = t.responsible_section
      ? `<span class="inline-block px-1.5 py-0.5 rounded text-xs font-bold ${sectionBadgeMap[t.responsible_section] || 'bg-gray-100 text-gray-600'}">${escapeHtml(t.responsible_section)}</span>`
      : `<span class="text-xs text-gray-300">未設定</span>`;

    // セクション別人数
    const sc = t.section_counts || { Pro: 0, A: 0, B: 0, C: 0 };
    const sectionCountsStr = `<span class="text-gray-400 text-xs">Pro:${sc.Pro} A:${sc.A} B:${sc.B} C:${sc.C}</span>`;

    return `
      <div class="flex flex-col gap-0.5 border-b border-gray-100 pb-2">
        <div class="flex items-center justify-between">
          <span class="text-sm text-gray-700 font-medium">${escapeHtml(t.tutor_name)}</span>
          <span class="${cls} text-sm">${icon}${availStr}名</span>
        </div>
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-1">${sectionBadge}</div>
          <div>${detailStr}</div>
        </div>
        <div class="text-right">${sectionCountsStr}</div>
      </div>`;
  }).join('');
}

// ── Tab switch ──

function handoverSwitchTab(tab) {
  handoverActiveTab = tab;

  // Tab button styles
  const tabHandover = document.getElementById('handover-tab-handover');
  const tabNew      = document.getElementById('handover-tab-new');
  if (tabHandover) tabHandover.className = `px-4 py-2 text-sm font-semibold rounded-t-lg transition border-b-2 ${
    tab === 'handover' ? 'border-blue-600 text-blue-700 bg-blue-50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
  }`;
  if (tabNew) tabNew.className = `px-4 py-2 text-sm font-semibold rounded-t-lg transition border-b-2 ${
    tab === 'new' ? 'border-orange-500 text-orange-700 bg-orange-50' : 'border-transparent text-gray-500 hover:text-gray-700 hover:bg-gray-50'
  }`;

  // Filters visibility
  const filtersHandover = document.getElementById('handover-filters-handover');
  const filtersNew      = document.getElementById('handover-filters-new');
  if (filtersHandover) filtersHandover.classList.toggle('hidden', tab !== 'handover');
  if (filtersNew)      filtersNew.classList.toggle('hidden', tab !== 'new');

  // Table visibility
  const tableHandover = document.getElementById('handover-table');
  const tableNew      = document.getElementById('new-assign-table');
  if (tableHandover) tableHandover.classList.toggle('hidden', tab !== 'handover');
  if (tableNew)      tableNew.classList.toggle('hidden', tab !== 'new');
  const tablePro = document.getElementById('pro-assign-table');
  if (tablePro) tablePro.classList.toggle('hidden', tab !== 'pro');
  const tabPro = document.getElementById('handover-tab-pro');
  if (tabPro) tabPro.classList.toggle('bg-purple-100', tab === 'pro');
  const exportButton = document.getElementById('handover-export-btn');
  if (exportButton) exportButton.classList.remove('hidden');

  // Footer
  const footer = document.getElementById('handover-count-footer');
  if (footer) footer.innerHTML = tab === 'handover' ? _handoverCountLabel() : _newAssignCountLabel();
  if (tab === 'pro') loadProAssignmentTab();
}

async function loadProAssignmentTab() {
  const root = document.getElementById('content'), tbody = document.getElementById('pro-assign-table-body');
  if (!tbody || !sessionToken || !['admin', 'leader'].includes(currentUser?.role)) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role, generation = ++proAssignReadGeneration;
  const current = () => generation === proAssignReadGeneration && sessionToken === token && currentUser?.id === userId && currentUser?.role === role && currentPage === 'handover' && handoverActiveTab === 'pro' && document.getElementById('content') === root && document.getElementById('pro-assign-table-body') === tbody;
  proAssignStudents = [];
  const footer = document.getElementById('handover-count-footer');
  if (footer) footer.textContent = 'PRO割り振り対象を取得中...';
  tbody.innerHTML = '<tr><td colspan="8" class="p-6 text-center">PRO割り振り対象・希望カリキュラムを取得中...</td></tr>';
  try {
    const res = await axios.get(`${API_BASE}/api/handover/pro-assignments`, { headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('PRO assignment lookup failed');
    proAssignStudents = res.data.data || [];
    tbody.innerHTML = _renderHandoverRows(proAssignStudents, 'pro');
    const footer = document.getElementById('handover-count-footer');
    if (footer) footer.textContent = `PRO割り振り対象: ${proAssignStudents.length}名（前月Pro延長審査が延長／永久会員ページの来月PRO開始予定）`;
  } catch {
    if (current()) {
      tbody.innerHTML = '<tr><td colspan="8" class="p-6 text-center text-red-600">データ取得に失敗しました。延長管理との連携とフォームの共有設定を確認してください。<button data-handover-read-action="tab" data-handover-tab="pro" class="ml-3 underline">再試行</button></td></tr>';
      if (footer) footer.textContent = 'PRO割り振り対象を取得できませんでした';
    }
  }
}

// ── Filter & sort handlers (引き継ぎ管理タブ) ──

function handoverApplyFilter() {
  handoverFilterAssigned = document.getElementById('handover-filter-assigned').value;
  handoverFilterHandover = document.getElementById('handover-filter-handover').value;
  _refreshHandoverTable();
}

function handoverSort(col) {
  if (handoverSortColumn === col) {
    handoverSortDirection = handoverSortDirection === 'asc' ? 'desc' : 'asc';
  } else {
    handoverSortColumn    = col;
    handoverSortDirection = 'asc';
  }
  _refreshHandoverTable();
}

function _refreshHandoverTable() {
  const tbody = document.getElementById('handover-table-body');
  const footer = document.getElementById('handover-count-footer');
  if (tbody)  tbody.innerHTML  = _renderHandoverRows();
  if (footer) footer.innerHTML = _handoverCountLabel();

  // Re-render th headers so sort arrows update
  const table = tbody ? tbody.closest('table') : null;
  if (table) {
    const headers = table.querySelectorAll('thead th[data-handover-read-action="sort"]');
    const cols = ['student_id', 'name', 'lesson_progress', 'homeroom_tutor', 'expected_progress'];
    const labels = ['学籍番号', '生徒名', 'レッスン進捗', '担当Tutor', '予想進捗'];
    headers.forEach((th, i) => {
      if (cols[i]) th.outerHTML = _handoverTh(cols[i], labels[i]);
    });
  }
}

// ── Filter & sort handlers (新規割り振りタブ) ──

let newAssignMonthReadGeneration = 0;
async function newAssignChangeMonth(month) {
  const root = document.getElementById('content');
  if (!['current', 'next'].includes(month) || month === newAssignMonth || !root || !sessionToken ||
      !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'handover' || handoverActiveTab !== 'new') return;
  const generation = ++newAssignMonthReadGeneration, token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const loadedMonth = newAssignMonth, loadedStudents = newAssignStudents;
  const assigned = newAssignFilterAssigned, handover = newAssignFilterHandover;
  const select = document.getElementById('new-assign-month'), tbody = document.getElementById('new-assign-table-body');
  const current = () => generation === newAssignMonthReadGeneration && sessionToken === token && currentUser?.id === userId &&
    currentUser?.role === role && currentPage === 'handover' && handoverActiveTab === 'new' && document.getElementById('content') === root &&
    document.getElementById('new-assign-month') === select && document.getElementById('new-assign-table-body') === tbody &&
    newAssignMonth === loadedMonth && newAssignStudents === loadedStudents && newAssignFilterAssigned === assigned && newAssignFilterHandover === handover;
  if (select) select.disabled = true;
  if (tbody) tbody.innerHTML = '<tr><td colspan="11" class="px-4 py-8 text-center text-gray-400"><i class="fas fa-spinner fa-spin mr-2"></i>読み込み中...</td></tr>';
  try {
    const res = await axios.get(`${API_BASE}/api/handover/new-assignments`, { params: { month }, headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Assignment month rejected');
    newAssignMonth = month;
    newAssignStudents = res.data.data || [];
    newAssignTargetMonth = res.data.target_month || res.data.next_month || '';
    newAssignFilterAssigned = 'all';
    newAssignFilterHandover = 'all';
    _renderHandoverLayout();
  } catch {
    if (!current()) return;
    console.error('[Handover] Assignment month read failed');
    if (select) select.value = newAssignMonth;
    _refreshNewAssignTable();
    showNotification('データの読み込みに失敗しました', 'error');
  } finally {
    if (generation === newAssignMonthReadGeneration && select && document.getElementById('new-assign-month') === select) select.disabled = false;
  }
}

function newAssignApplyFilter() {
  newAssignFilterAssigned = document.getElementById('new-assign-filter-assigned').value;
  newAssignFilterHandover = document.getElementById('new-assign-filter-handover').value;
  _refreshNewAssignTable();
}

function newAssignSort(col) {
  if (newAssignSortColumn === col) {
    newAssignSortDirection = newAssignSortDirection === 'asc' ? 'desc' : 'asc';
  } else {
    newAssignSortColumn    = col;
    newAssignSortDirection = 'asc';
  }
  _refreshNewAssignTable();
}

function _refreshNewAssignTable() {
  const tbody = document.getElementById('new-assign-table-body');
  const footer = document.getElementById('handover-count-footer');
  if (tbody)  tbody.innerHTML  = _renderNewAssignRows();
  if (footer && handoverActiveTab === 'new') footer.innerHTML = _newAssignCountLabel();

  // Re-render th headers
  const table = tbody ? tbody.closest('table') : null;
  if (table) {
    const headers = table.querySelectorAll('thead th[data-handover-read-action="sort-new"]');
    const cols   = ['lesson_start_date', 'student_id', 'name', 'lesson_progress', 'homeroom_tutor', 'expected_progress'];
    const labels = ['レッスン開始月', '学籍番号', '生徒名', 'レッスン進捗', '担当Tutor', '予想進捗'];
    headers.forEach((th, i) => {
      if (cols[i]) th.outerHTML = _newAssignTh(cols[i], labels[i]);
    });
  }
}

function _getNewAssignFiltered() {
  let data = [...newAssignStudents];

  if (newAssignFilterAssigned !== 'all') {
    data = data.filter(s => s.homeroom_tutor === newAssignFilterAssigned);
  }
  if (newAssignFilterHandover === '__empty__') {
    data = data.filter(s => !s.handover_tutor_name);
  } else if (newAssignFilterHandover !== 'all') {
    data = data.filter(s => s.handover_tutor_name === newAssignFilterHandover);
  }

  data.sort((a, b) => {
    let va = a[newAssignSortColumn];
    let vb = b[newAssignSortColumn];

    if (newAssignSortColumn === 'lesson_progress') {
      va = va == null ? -1 : parseInt(va, 10);
      vb = vb == null ? -1 : parseInt(vb, 10);
      return newAssignSortDirection === 'asc' ? va - vb : vb - va;
    }
    if (newAssignSortColumn === 'expected_progress') {
      const isProA = a.contract_plan === 'PROプラン';
      const isProB = b.contract_plan === 'PROプラン';
      va = isProA || a.lesson_progress == null ? -1 : parseInt(a.lesson_progress, 10) + (a.remaining_lessons || 0);
      vb = isProB || b.lesson_progress == null ? -1 : parseInt(b.lesson_progress, 10) + (b.remaining_lessons || 0);
      return newAssignSortDirection === 'asc' ? va - vb : vb - va;
    }
    // lesson_start_date: 'yyyy/mm/dd' 文字列を辞書順でソート（= 日付順）
    va = va == null ? '' : String(va);
    vb = vb == null ? '' : String(vb);
    if (va < vb) return newAssignSortDirection === 'asc' ? -1 : 1;
    if (va > vb) return newAssignSortDirection === 'asc' ? 1 : -1;
    return 0;
  });

  return data;
}

function _renderNewAssignRows() {
  const data = _getNewAssignFiltered();
  if (data.length === 0) {
    return `<tr><td colspan="12" class="px-4 py-8 text-center text-gray-400">
      <i class="fas fa-inbox text-3xl mb-2"></i><p>対象生徒がいません</p>
    </td></tr>`;
  }

  const tutorOptions = handoverTutorSidebar
    .map(t => `<option value="${studentDisplayAttribute(t.tutor_name)}">${escapeHtml(t.tutor_name)}</option>`)
    .join('');

  return data.map(s => {
    const isPro      = s.contract_plan === 'PROプラン';
    const progress   = (s.lesson_progress != null && !isPro) ? parseInt(s.lesson_progress, 10) : null;
    const badge      = _handoverProgressBadge(progress, isPro);
    const remaining  = s.remaining_lessons || 0;

    let expectedProgress = null;
    let expectedBadge = '';
    if (!isPro && progress != null) {
      expectedProgress = progress + remaining;
      expectedBadge = _handoverProgressBadge(expectedProgress, false);
    }

    const continuedMonthsBadge = _handoverContinuedMonthsBadge(s.lesson_start_date, s.suspension_months);
    const assignedDisplay = getTutorDisplayName(s.homeroom_tutor) || s.homeroom_tutor || '-';

    // レッスン開始月表示 (yyyy/mm/dd → yyyy/mm)
    const lessonStartDisplay = s.lesson_start_date
      ? String(s.lesson_start_date).substring(0, 7)
      : '-';

    const notionUrl = studentDisplayLink(s.notion_url);
    const discordUrl = studentDisplayLink(s.discord_url);
    const notionLink  = notionUrl
      ? `<a href="${notionUrl}" target="_blank" rel="noopener noreferrer" class="text-blue-600 hover:underline mr-2" title="${s.customer_link_mode ? '顧客管理' : 'Notion'}"><i class="fas fa-external-link-alt"></i> ${s.customer_link_mode ? '顧客管理' : 'Notion'}</a>`
      : `<span class="text-gray-300 mr-2">${s.customer_link_mode ? '顧客管理' : 'Notion'}</span>`;
    const discordLink = discordUrl
      ? `<a href="${discordUrl}" target="_blank" rel="noopener noreferrer" class="text-indigo-600 hover:underline" title="Discord"><i class="fab fa-discord"></i> Discord</a>`
      : `<span class="text-gray-300">Discord</span>`;

    const currentHandover = s.handover_tutor_name || '';

    const expectedProgressDisplay = isPro
      ? '<span class="text-gray-400 text-xs">Pro</span>'
      : (expectedProgress != null
          ? `<span class="font-semibold text-gray-700">${expectedProgress}</span><span class="text-gray-400 text-xs ml-1">(+${remaining})</span>${expectedBadge}`
          : '<span class="text-gray-400 text-xs">-</span>');

    const expectedSectionDisplay = isPro
      ? _handoverProgressBadge(null, true)
      : (expectedProgress != null ? expectedBadge : '<span class="text-gray-400 text-xs">-</span>');

    return `
      <tr class="border-b border-gray-100 hover:bg-orange-50 transition">
        <td class="px-4 py-3 font-semibold text-orange-700 text-sm whitespace-nowrap">${escapeHtml(lessonStartDisplay)}</td>
        <td class="px-4 py-3 text-gray-600 font-mono text-xs">${escapeHtml(s.student_id || '-')}</td>
        <td class="px-4 py-3 font-medium text-gray-800">${escapeHtml(s.name || '-')}</td>
        <td class="px-4 py-3 text-sm text-gray-600 whitespace-nowrap">${escapeHtml(s.contract_plan || '-')}</td>
        <td class="px-4 py-3 text-center whitespace-nowrap">${renderStudentTextTypeBadge(s.text_type)}</td>
        <td class="px-4 py-3 text-center">
          ${isPro
            ? '<span class="inline-block px-1.5 py-0.5 rounded text-xs font-bold bg-purple-100 text-purple-700">Pro</span>'
            : `<span class="font-semibold text-gray-700">${progress != null ? progress : '-'}</span>${badge}`
          }
        </td>
        <td class="px-4 py-3 text-gray-700">${escapeHtml(assignedDisplay)}</td>
        <td class="px-4 py-3">${continuedMonthsBadge}</td>
        <td class="px-4 py-3 text-center">${expectedProgressDisplay}</td>
        <td class="px-4 py-3 text-center">${expectedSectionDisplay}</td>
        <td class="px-4 py-3">
          <select
            class="w-full px-2 py-1.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-orange-500 bg-white"
            data-handover-entry="assignment" data-handover-entry-view="new" data-handover-entry-id="${studentDisplayAttribute(s.student_id)}"
          >
            <option value="">— 未設定 —</option>
            ${tutorOptions.replace(
              `value="${studentDisplayAttribute(currentHandover)}"`,
              `value="${studentDisplayAttribute(currentHandover)}" selected`
            )}
          </select>
        </td>
        <td class="px-4 py-3 whitespace-nowrap text-xs">
          <div class="flex items-center gap-2">
            ${notionLink}${discordLink}
            <button
              data-handover-entry="copy" data-handover-entry-view="new" data-handover-entry-id="${studentDisplayAttribute(s.student_id)}"
              class="ml-1 inline-flex items-center gap-1 px-2 py-1 rounded bg-gray-100 hover:bg-gray-200 text-gray-600 hover:text-gray-800 transition text-xs font-medium"
              title="コピー"
            >
              <i class="fas fa-copy"></i>
            </button>
          </div>
        </td>
      </tr>`;
  }).join('');
}

// ── Assignment save ──

const handoverAssignmentWrites = new Set();
let handoverSidebarReadGeneration = 0;
async function saveHandoverAssignment(studentId, tutorName, view, control) {
  const root = document.getElementById('content');
  const list = view === 'pro' ? proAssignStudents : view === 'handover' ? handoverStudents : newAssignStudents;
  const student = list.find(row => row.student_id === studentId);
  if (!root || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'handover' ||
      handoverActiveTab !== view || !student || (control && (control.disabled || !root.contains(control)))) return;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const month = newAssignMonth, targetMonth = newAssignTargetMonth;
  const filters = [handoverFilterAssigned, handoverFilterHandover, newAssignFilterAssigned, newAssignFilterHandover];
  const sidebar = document.getElementById('handover-sidebar-list'), footer = document.getElementById('handover-count-footer');
  const key = JSON.stringify([token, userId, studentId]);
  if (handoverAssignmentWrites.has(key)) return;
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'handover' && handoverActiveTab === view && document.getElementById('content') === root &&
    (view === 'pro' ? proAssignStudents : view === 'handover' ? handoverStudents : newAssignStudents) === list && list.includes(student) && student.student_id === studentId &&
    newAssignMonth === month && newAssignTargetMonth === targetMonth &&
    [handoverFilterAssigned, handoverFilterHandover, newAssignFilterAssigned, newAssignFilterHandover].every((value, i) => value === filters[i]) &&
    document.getElementById('handover-sidebar-list') === sidebar && document.getElementById('handover-count-footer') === footer &&
    (!control || root.contains(control));
  handoverAssignmentWrites.add(key);
  if (control) control.disabled = true;
  try {
    const res = await axios.put(`${API_BASE}/api/handover/students/${encodeURIComponent(studentId)}/assignment`,
      { handover_tutor_name: tutorName || null, assignment_month: view === 'new' ? month : 'next' },
      { headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Assignment rejected');
    student.handover_tutor_name = tutorName || '';
    for (const rows of [handoverStudents, newAssignStudents, ...(view === 'pro' ? [proAssignStudents] : [])]) {
      const matching = rows.find(s => s.student_id === studentId);
      if (matching) matching.handover_tutor_name = tutorName || '';
    }
    if (view === 'pro') {
      const handoverBody = document.getElementById('handover-table-body');
      const newBody = document.getElementById('new-assign-table-body');
      if (handoverBody) handoverBody.innerHTML = _renderHandoverRows();
      if (newBody) newBody.innerHTML = _renderNewAssignRows();
    }
    const label = view === 'handover' ? '引き継ぎ先' : '割り振り先';
    showNotification(tutorName ? `${label}を「${studentDisplayText(tutorName)}」に設定しました` : `${label}をリセットしました`, 'success');
    const generation = ++handoverSidebarReadGeneration;
    try {
      const sidebarRes = await axios.get(`${API_BASE}/api/handover/tutor-sidebar`, { headers: { Authorization: `Bearer ${token}` } });
      if (!current() || generation !== handoverSidebarReadGeneration) return;
      handoverTutorSidebar = sidebarRes.data.data || [];
      if (sidebar) sidebar.innerHTML = _renderHandoverSidebar();
    } catch { if (!current() || generation !== handoverSidebarReadGeneration) return; }
    if (current() && footer) footer.innerHTML = view === 'pro' ? `PRO割り振り対象: ${proAssignStudents.length}名` : view === 'handover' ? _handoverCountLabel() : _newAssignCountLabel();
  } catch {
    if (current()) { console.error('[Handover] Assignment update failed'); showNotification('保存に失敗しました', 'error'); }
  } finally {
    handoverAssignmentWrites.delete(key);
    if (control && document.getElementById('content') === root && root.contains(control)) {
      if (current()) control.value = student.handover_tutor_name || '';
      control.disabled = false;
    }
  }
}
async function handoverUpdateAssignment(studentId, tutorName, control) {
  return saveHandoverAssignment(studentId, tutorName, 'handover', control);
}
async function newAssignUpdateAssignment(studentId, tutorName, control) {
  return saveHandoverAssignment(studentId, tutorName, 'new', control);
}

// ============================================================
// Tutor Red List Page
// ============================================================

let tutorRedListData = [];
let tutorRedListYear  = new Date().getFullYear();
let tutorRedListMonth = new Date().getMonth() + 1;

/**
 * Tutorレッドリストページを描画する
 */
let tutorRedPageReadGeneration = 0;
const tutorRedRecalcWrites = new Set();
function captureTutorRedPageRead() {
  const root = document.getElementById('content'), loading = document.getElementById('loading');
  if (!root || !loading || !sessionToken || currentUser?.role !== 'admin' || currentPage !== 'tutor-red-list') return null;
  const token = sessionToken, userId = currentUser.id, year = tutorRedListYear, month = tutorRedListMonth;
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === 'admin' &&
    currentPage === 'tutor-red-list' && tutorRedListYear === year && tutorRedListMonth === month &&
    document.getElementById('content') === root && document.getElementById('loading') === loading;
  return { root, loading, token, userId, year, month, current };
}
async function renderTutorRedListPage(operationCurrent = () => true) {
  const root = document.getElementById('content'), loading = document.getElementById('loading');
  if (!root || !loading || currentPage !== 'tutor-red-list' || !operationCurrent()) return false;
  const generation = ++tutorRedPageReadGeneration, state = captureTutorRedPageRead();
  if (!state) {
    loading.classList.add('hidden');
    root.classList.remove('hidden');
    tutorRedListData = [];
    root.innerHTML = '<div class="text-center py-16 text-gray-500"><i class="fas fa-lock text-5xl mb-4"></i><p class="text-lg font-semibold">アクセス権限がありません</p><p class="text-sm mt-2">このページは管理者のみ閲覧できます。</p></div>';
    return false;
  }
  const current = () => generation === tutorRedPageReadGeneration && state.current() && operationCurrent();
  loading.classList.remove('hidden');
  root.classList.add('hidden');
  try {
    const res = await axios.get(`${API_BASE}/api/tutor-red-list?year=${state.year}&month=${state.month}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return false;
    tutorRedListData = res.data.success ? res.data.data : [];
  } catch {
    if (!current()) return false;
    console.error('[TutorRedList] List read failed');
    tutorRedListData = [];
  }
  if (!current()) return false;
  loading.classList.add('hidden');
  root.classList.remove('hidden');
  _renderTutorRedListContent();
  return true;
}

/**
 * ページコンテンツを描画（再描画共通）
 */
function _renderTutorRedListContent() {
  const content = document.getElementById('content');
  if (!content) return;

  const highList   = tutorRedListData.filter(e => e.rank === 'High');
  const middleList = tutorRedListData.filter(e => e.rank === 'Middle');
  const lowList    = tutorRedListData.filter(e => e.rank === 'Low');

  content.innerHTML = `
    <!-- ヘッダー操作エリア -->
    <div class="bg-white rounded-lg shadow-md p-6 mb-6">
      <div class="flex flex-wrap items-center gap-4">
        <h1 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-exclamation-triangle text-red-500 mr-2"></i>Tutorレッドリスト
        </h1>

        <!-- 月選択 -->
        <div class="flex items-center gap-2 ml-2">
          <label class="text-sm font-medium text-gray-700"><i class="fas fa-calendar mr-1"></i>集計月:</label>
          <button data-tutor-red-month="previous" class="px-3 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 transition">
            <i class="fas fa-chevron-left"></i>
          </button>
          <span class="px-4 py-2 bg-gray-100 rounded font-semibold min-w-[120px] text-center">
            ${tutorRedListYear}年${tutorRedListMonth}月
          </span>
          <button data-tutor-red-month="next" class="px-3 py-2 bg-purple-600 text-white rounded hover:bg-purple-700 transition">
            <i class="fas fa-chevron-right"></i>
          </button>
        </div>

        <!-- 再計算ボタン -->
        <button id="tutor-red-recalc" onclick="recalcTutorRedList()" class="px-4 py-2 bg-red-600 text-white rounded-lg hover:bg-red-700 transition font-semibold">
          <i class="fas fa-sync-alt mr-2"></i>スコア再計算
        </button>

        <div class="text-xs text-gray-400 ml-2">
          <i class="fas fa-info-circle mr-1"></i>
          助っ人依頼1回=1点 / MTG・研修・1on1出席率70%以下=3点
          <span class="ml-2 font-semibold text-red-600">High≥7点</span>
          <span class="ml-1 font-semibold text-orange-500">Middle 4〜6点</span>
          <span class="ml-1 font-semibold text-yellow-600">Low 3点</span>
        </div>
      </div>
    </div>

    <!-- サマリー -->
    <div class="grid grid-cols-3 gap-4 mb-6">
      <div class="bg-red-50 border border-red-200 rounded-lg p-4 text-center">
        <div class="text-3xl font-bold text-red-600">${highList.length}</div>
        <div class="text-sm font-semibold text-red-500 mt-1"><i class="fas fa-arrow-up mr-1"></i>High（7点以上）</div>
      </div>
      <div class="bg-orange-50 border border-orange-200 rounded-lg p-4 text-center">
        <div class="text-3xl font-bold text-orange-500">${middleList.length}</div>
        <div class="text-sm font-semibold text-orange-400 mt-1"><i class="fas fa-minus mr-1"></i>Middle（4〜6点）</div>
      </div>
      <div class="bg-yellow-50 border border-yellow-200 rounded-lg p-4 text-center">
        <div class="text-3xl font-bold text-yellow-600">${lowList.length}</div>
        <div class="text-sm font-semibold text-yellow-500 mt-1"><i class="fas fa-arrow-down mr-1"></i>Low（3点）</div>
      </div>
    </div>

    <!-- リスト本体 -->
    <div class="space-y-6">
      ${_renderTutorRedListSection('High',   highList,   'red',    'fas fa-arrow-up',  '7点以上')}
      ${_renderTutorRedListSection('Middle', middleList, 'orange', 'fas fa-minus',     '4〜6点')}
      ${_renderTutorRedListSection('Low',    lowList,    'yellow', 'fas fa-arrow-down','3点')}
    </div>

    ${tutorRedListData.length === 0 ? `
      <div class="bg-white rounded-lg shadow-md p-12 text-center text-gray-500 mt-6">
        <i class="fas fa-check-circle text-5xl text-green-400 mb-4"></i>
        <p class="text-lg font-semibold text-green-600">レッドリスト対象のTutorはいません</p>
        <p class="text-sm mt-2 text-gray-400">「スコア再計算」を押すと最新データで更新されます。</p>
      </div>
    ` : ''}
  `;
}

/**
 * ランクセクション（High / Middle / Low）の描画
 */
function _renderTutorRedListSection(rank, list, color, iconClass, scoreLabel) {
  const colorMap = {
    red:    { bg: 'bg-red-50',    border: 'border-red-200',    header: 'bg-red-600',    badge: 'bg-red-100 text-red-700',    text: 'text-red-600'    },
    orange: { bg: 'bg-orange-50', border: 'border-orange-200', header: 'bg-orange-500', badge: 'bg-orange-100 text-orange-700', text: 'text-orange-500' },
    yellow: { bg: 'bg-yellow-50', border: 'border-yellow-200', header: 'bg-yellow-500', badge: 'bg-yellow-100 text-yellow-700', text: 'text-yellow-600' },
  };
  const c = colorMap[color];

  return `
    <div class="${c.bg} ${c.border} border rounded-lg shadow-sm overflow-hidden">
      <!-- セクションヘッダー -->
      <div class="${c.header} text-white px-6 py-3 flex items-center gap-3">
        <i class="${iconClass} text-lg"></i>
        <span class="text-lg font-bold">${rank}</span>
        <span class="text-sm opacity-90">${scoreLabel}</span>
        <span class="ml-auto bg-white/20 rounded-full px-3 py-0.5 text-sm font-semibold">${list.length}名</span>
      </div>

      ${list.length === 0 ? `
        <div class="px-6 py-6 text-center text-gray-400">
          <i class="fas fa-check text-2xl mb-2"></i>
          <p class="text-sm">対象者なし</p>
        </div>
      ` : `
        <div class="divide-y divide-gray-200">
          ${list.map(entry => _renderTutorRedListCard(entry, c)).join('')}
        </div>
      `}
    </div>
  `;
}

/**
 * 各TutorカードのHTML
 */
function _renderTutorRedListCard(entry, c) {
  const registeredAt = entry.registered_at
    ? new Date(entry.registered_at).toLocaleDateString('ja-JP', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : '不明';

  const satisfactionStr = entry.current_satisfaction !== null && entry.current_satisfaction !== undefined
    ? Number(entry.current_satisfaction).toFixed(2)
    : '-';
  const satisfactionColor = entry.current_satisfaction !== null && entry.current_satisfaction !== undefined && entry.current_satisfaction < 80
    ? 'text-red-600 font-bold' : 'text-gray-700';

  const attendanceStr = entry.current_attendance_rate !== null && entry.current_attendance_rate !== undefined
    ? Number(entry.current_attendance_rate).toFixed(1) + '%'
    : '-';
  const attendanceColor = entry.current_attendance_rate !== null && entry.current_attendance_rate !== undefined && entry.current_attendance_rate <= 70
    ? 'text-red-600 font-bold' : 'text-gray-700';

  const helperCount = entry.current_helper_request_count ?? 0;
  const helperColor = helperCount >= 5 ? 'text-red-600 font-bold' : helperCount >= 3 ? 'text-orange-600 font-semibold' : 'text-gray-700';

  const cs = entry.correspondence_status || '未対応';
  const statusColorMap = {
    '未対応': 'border-gray-300 text-gray-600',
    '対応中': 'border-blue-400 text-blue-700 bg-blue-50',
    '対応済み': 'border-green-500 text-green-700 bg-green-50',
  };
  const statusColor = statusColorMap[cs] || statusColorMap['未対応'];

  const ao = studentDisplayAttribute(entry.assigned_to || '');
  const team = escapeHtml(entry.snapshot_team || entry.current_team || '未所属');

  // スキルスコア（アンケート点数）
  const skillTotal = entry.skill_total_score;
  const skillStr   = skillTotal !== null && skillTotal !== undefined
    ? `${Math.round(skillTotal)}点`
    : '-';
  const skillColor = skillTotal !== null && skillTotal !== undefined && skillTotal < 210
    ? 'text-red-600 font-bold' : 'text-gray-700';

  // スコア内訳バッジ
  const helperScoreBadge = entry.helper_request_score > 0
    ? `<span class="text-xs bg-orange-100 text-orange-700 rounded px-2 py-0.5">助っ人依頼 +${studentDisplayText(entry.helper_request_score)}点</span>`
    : '';
  const attendanceScoreBadge = entry.attendance_score > 0
    ? `<span class="text-xs bg-red-100 text-red-700 rounded px-2 py-0.5">出席率低下 +${studentDisplayText(entry.attendance_score)}点</span>`
    : '';
  const skillScoreBadge = (skillTotal !== null && skillTotal !== undefined && skillTotal < 210)
    ? `<span class="text-xs bg-purple-100 text-purple-700 rounded px-2 py-0.5">熱量低下 +3点</span>`
    : '';

  return `
    <div class="bg-white px-6 py-4 flex flex-wrap gap-4 items-start">
      <!-- 左: Tutor情報 -->
      <div class="flex-1 min-w-[200px]">
        <div class="flex items-center gap-2 mb-1">
          <span class="font-bold text-gray-900 text-base">${escapeHtml(entry.tutor_name)}</span>
          <span class="text-xs text-gray-400">${escapeHtml(team)}</span>
          <span class="${c.text} font-bold text-sm ml-1">${studentDisplayText(entry.total_score)}点</span>
        </div>
        <div class="flex flex-wrap gap-1 mb-2">
          ${helperScoreBadge}
          ${attendanceScoreBadge}
          ${skillScoreBadge}
        </div>
        <div class="text-xs text-gray-400">
          <i class="fas fa-clock mr-1"></i>登録日時: ${registeredAt}
        </div>
      </div>

      <!-- 中: 現在のデータ -->
      <div class="flex gap-6 items-center flex-wrap">
        <!-- 満足度 -->
        <div class="text-center">
          <div class="text-xs text-gray-400 mb-1">満足度平均</div>
          <div class="text-lg font-bold ${satisfactionColor}">${satisfactionStr}</div>
        </div>
        <!-- 出席率 -->
        <div class="text-center">
          <div class="text-xs text-gray-400 mb-1">MTG出席率</div>
          <div class="text-lg font-bold ${attendanceColor}">${attendanceStr}</div>
        </div>
        <!-- 助っ人依頼 -->
        <div class="text-center">
          <div class="text-xs text-gray-400 mb-1">助っ人依頼</div>
          <div class="text-lg font-bold ${helperColor}">${studentDisplayText(helperCount)}回</div>
        </div>
        <!-- アンケート点数 -->
        <div class="text-center">
          <div class="text-xs text-gray-400 mb-1">アンケート点数</div>
          <div class="text-lg font-bold ${skillColor}">${skillStr}</div>
        </div>
      </div>

      <!-- 右: 対応状況 -->
      <div class="flex flex-col gap-2 items-end min-w-[9rem]">
        <!-- 対応状況セレクト -->
        <select data-tutor-red-action="status" data-tutor-red-id="${studentDisplayAttribute(entry.tutor_id)}"
                id="trl-status-${studentDisplayAttribute(entry.tutor_id)}"
                class="w-full border ${statusColor} rounded-lg px-2 py-1.5 text-xs font-semibold focus:ring-2 focus:ring-purple-400 cursor-pointer">
          <option value="未対応"  ${cs === '未対応'  ? 'selected' : ''}>未対応</option>
          <option value="対応中"  ${cs === '対応中'  ? 'selected' : ''}>対応中</option>
          <option value="対応済み" ${cs === '対応済み' ? 'selected' : ''}>対応済み</option>
        </select>
        <!-- 担当者 -->
        <div class="flex items-center w-full border border-gray-200 rounded-lg px-2 py-1 bg-gray-50 gap-1">
          <i class="fas fa-user-tie text-purple-300 text-xs flex-shrink-0"></i>
          <input id="trl-assigned-${studentDisplayAttribute(entry.tutor_id)}" type="text"
                 value="${ao}"
                 placeholder="担当者名"
                 data-tutor-red-action="assigned" data-tutor-red-id="${studentDisplayAttribute(entry.tutor_id)}"
                 class="bg-transparent text-xs text-gray-700 placeholder-gray-300 w-full focus:outline-none min-w-0">
        </div>
        <!-- 削除ボタン -->
        <button data-tutor-red-action="delete" data-tutor-red-id="${studentDisplayAttribute(entry.tutor_id)}"
                class="w-full flex items-center justify-center gap-1 border border-gray-300 text-gray-500 hover:border-red-400 hover:text-red-500 px-2 py-1 rounded-lg text-xs transition">
          <i class="fas fa-times"></i>除外
        </button>
      </div>
    </div>
  `;
}

function tutorRedCardEntry(control) {
  if (!control || control.disabled || !sessionToken || currentUser?.role !== 'admin' ||
      currentPage !== 'tutor-red-list' || !document.getElementById('content')?.contains(control)) return null;
  return tutorRedListData.find(entry => String(entry.tutor_id) === control.dataset.tutorRedId) || null;
}
function handleTutorRedCardChange(event) {
  const control = event.target?.closest?.('select[data-tutor-red-action="status"], input[data-tutor-red-action="assigned"]');
  const entry = tutorRedCardEntry(control);
  if (!entry) return;
  if (control.dataset.tutorRedAction === 'status' && ['未対応', '対応中', '対応済み'].includes(control.value)) {
    return updateTutorRedListStatus(entry.tutor_id, control.value, control);
  }
  if (control.dataset.tutorRedAction === 'assigned') return updateTutorRedListAssigned(entry.tutor_id, control.value, control);
}
function handleTutorRedCardClick(event) {
  const control = event.target?.closest?.('button[data-tutor-red-action="delete"]');
  const entry = tutorRedCardEntry(control);
  if (entry) return deleteTutorRedListEntry(entry.tutor_id, entry.tutor_name || '', control);
}
document.addEventListener('change', handleTutorRedCardChange);
document.addEventListener('click', handleTutorRedCardClick);

/**
 * Tutorレッドリストの集計月変更
 */
async function changeTutorRedListMonth(offset) {
  tutorRedListMonth += offset;
  if (tutorRedListMonth > 12) { tutorRedListMonth = 1;  tutorRedListYear++; }
  if (tutorRedListMonth < 1)  { tutorRedListMonth = 12; tutorRedListYear--; }
  await renderTutorRedListPage();
}

/**
 * スコア再計算APIを呼び出す
 */
async function recalcTutorRedList() {
  const state = captureTutorRedPageRead();
  if (!state) return;
  const key = JSON.stringify([state.token, state.userId, state.year, state.month]);
  const button = document.getElementById('tutor-red-recalc');
  if (tutorRedRecalcWrites.has(key) || (button && (!state.root.contains(button) || button.disabled))) return;
  tutorRedRecalcWrites.add(key);
  if (button) button.disabled = true;
  try {
    showNotification('スコアを再計算中...', 'info');
    const res = await axios.post(`${API_BASE}/api/tutor-red-list/recalc`, { year: state.year, month: state.month },
      { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Recalculation rejected');
    showNotification(studentDisplayText(res.data.message || '再計算が完了しました'), 'success');
    await renderTutorRedListPage(state.current);
  } catch {
    if (state.current()) { console.error('[TutorRedList] Recalculation failed'); showNotification('再計算に失敗しました', 'error'); }
  } finally {
    tutorRedRecalcWrites.delete(key);
    if (button && document.getElementById('tutor-red-recalc') === button && document.getElementById('content') === state.root && state.root.contains(button)) button.disabled = false;
  }
}

/**
 * 対応状況を更新する
 */
const tutorRedPendingWrites = new Set();
function beginTutorRedWrite(tutorId, control, action, value) {
  const root = document.getElementById('content'), id = String(tutorId);
  if (!root || !sessionToken || currentUser?.role !== 'admin' || currentPage !== 'tutor-red-list' || !control || control.disabled ||
      !root.contains(control) || control.dataset.tutorRedId !== id || control.dataset.tutorRedAction !== action ||
      (action !== 'delete' && control.value !== value) || tutorRedPendingWrites.has(id)) return null;
  const cache = tutorRedListData, entry = cache.find(row => row.tutor_id === tutorId);
  if (!entry) return null;
  const token = sessionToken, userId = currentUser.id, year = tutorRedListYear, month = tutorRedListMonth;
  const previousStatus = entry.correspondence_status, previousAssigned = entry.assigned_to, name = entry.tutor_name;
  const controls = Array.from(root.querySelectorAll('[data-tutor-red-id]')).filter(node => node.dataset.tutorRedId === id);
  if (!controls.includes(control)) return null;
  const disabled = controls.map(node => node.disabled);
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === 'admin' &&
    currentPage === 'tutor-red-list' && document.getElementById('content') === root && tutorRedListYear === year && tutorRedListMonth === month &&
    tutorRedListData === cache && cache.includes(entry) && entry.tutor_id === tutorId && entry.tutor_name === name &&
    entry.correspondence_status === previousStatus && entry.assigned_to === previousAssigned &&
    controls.every(node => root.contains(node) && node.dataset.tutorRedId === id) && control.dataset.tutorRedAction === action &&
    (action === 'delete' || control.value === value);
  tutorRedPendingWrites.add(id);
  controls.forEach(node => { node.disabled = true; });
  return { entry, token, control, name, current,
    restore() { if (current() && action !== 'delete') control.value = (action === 'status' ? previousStatus : previousAssigned) || ''; },
    release() {
      tutorRedPendingWrites.delete(id);
      controls.forEach((node, i) => { if (document.getElementById('content') === root && root.contains(node)) node.disabled = disabled[i]; });
    }
  };
}
async function updateTutorRedListStatus(tutorId, status, control) {
  if (!['未対応', '対応中', '対応済み'].includes(status)) return;
  const state = beginTutorRedWrite(tutorId, control, 'status', status);
  if (!state) return;
  try {
    const res = await axios.patch(`${API_BASE}/api/tutor-red-list/${encodeURIComponent(tutorId)}/status`,
      { correspondence_status: status }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Tutor status rejected');
    state.entry.correspondence_status = status;
    const colorMap = { '未対応': 'border-gray-300 text-gray-600', '対応中': 'border-blue-400 text-blue-700 bg-blue-50', '対応済み': 'border-green-500 text-green-700 bg-green-50' };
    control.className = control.className.replace(/border-\S+ text-\S+( bg-\S+)?/g, '');
    control.classList.add(...colorMap[status].split(' '));
    showNotification('対応状況を更新しました', 'success');
  } catch {
    if (!state.current()) return;
    state.restore();
    console.error('[TutorRedList] Status update failed');
    showNotification('更新に失敗しました', 'error');
  } finally { state.release(); }
}
async function updateTutorRedListAssigned(tutorId, assignedTo, control) {
  if (typeof assignedTo !== 'string') return;
  const state = beginTutorRedWrite(tutorId, control, 'assigned', assignedTo);
  if (!state) return;
  try {
    const res = await axios.patch(`${API_BASE}/api/tutor-red-list/${encodeURIComponent(tutorId)}/status`,
      { assigned_to: assignedTo }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Tutor assignment rejected');
    state.entry.assigned_to = assignedTo;
    showNotification('担当者を更新しました', 'success');
  } catch {
    if (!state.current()) return;
    state.restore();
    console.error('[TutorRedList] Assignment update failed');
    showNotification('更新に失敗しました', 'error');
  } finally { state.release(); }
}
async function deleteTutorRedListEntry(tutorId, tutorName, control) {
  const state = beginTutorRedWrite(tutorId, control, 'delete');
  if (!state) return;
  try {
    if (!confirm(`「${state.name || ''}」をTutorレッドリストから除外しますか？\n（次回の再計算で条件に該当する場合は再登録されます）`) || !state.current()) return;
    const res = await axios.delete(`${API_BASE}/api/tutor-red-list/${encodeURIComponent(tutorId)}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Tutor deletion rejected');
    tutorRedListData = tutorRedListData.filter(entry => entry !== state.entry);
    _renderTutorRedListContent();
    showNotification(`「${studentDisplayText(state.name || '')}」をレッドリストから除外しました`, 'success');
  } catch {
    if (!state.current()) return;
    console.error('[TutorRedList] Delete failed');
    showNotification('削除に失敗しました', 'error');
  } finally { state.release(); }
}

// =============================================================================
// 日報管理ページ
// =============================================================================

// ─── ページ描画 ───────────────────────────────────────────────────────────────
async function renderDailyReportsPage(parentCurrent = () => true) {
  if (!parentCurrent()) return;
  document.getElementById('loading').classList.remove('hidden');
  document.getElementById('content').classList.add('hidden');

  try {
    const [tutorsRes, settingRes] = await Promise.all([
      axios.get('/api/daily-reports/tutors'),
      axios.get('/api/daily-reports/reminder-setting').catch(() => ({ data: { enabled: true } }))
    ]);
    if (!parentCurrent()) return;
    dailyReportTutors          = tutorsRes.data.success  ? tutorsRes.data.data    : [];
    dailyReportReminderEnabled = settingRes.data.enabled !== false;
  } catch (e) {
    if (!parentCurrent()) return;
    console.error('[DailyReports] fetch error');
    dailyReportTutors = [];
  }

  if (!parentCurrent()) return;
  document.getElementById('loading').classList.add('hidden');
  document.getElementById('content').classList.remove('hidden');
  _renderDailyReportsContent();
}

function _renderDailyReportsContent() {
  const container = document.getElementById('content');

  // 今日の日付（JST）- Intl.DateTimeFormat を使って正確に取得
  const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });

  // クルーは自分のTutorのみ
  const isCrew          = currentUser && currentUser.role === 'crew';
  const isAdminOrLeader = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader');
  const displayTutors = isCrew
    ? dailyReportTutors.filter(t => t.tutor_name === (currentUser.tutorName || currentUser.email))
    : dailyReportTutors;

  // トグルUI（admin/leader のみ表示）
  const toggleHtml = isAdminOrLeader ? `
    <div class="flex items-center gap-3">
      <span class="text-sm font-semibold text-gray-700">未提出通知</span>
      <button
        id="drReminderToggle"
        onclick="toggleDailyReportReminder()"
        class="relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${dailyReportReminderEnabled ? 'bg-green-500' : 'bg-gray-400'}"
      >
        <span
          id="drReminderIndicator"
          class="inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${dailyReportReminderEnabled ? 'translate-x-6' : 'translate-x-1'}"
        ></span>
      </button>
      <span id="drReminderLabel" class="text-sm font-bold ${dailyReportReminderEnabled ? 'text-green-600' : 'text-gray-500'}">
        ${dailyReportReminderEnabled ? 'ON' : 'OFF'}
      </span>
    </div>
  ` : '';

  // 前日の日付文字列（表示用）- JSTで正確に1日前を算出
  const [ty, tm, td] = todayStr.split('-').map(Number);
  const jstTodayMs = new Date(Date.UTC(ty, tm - 1, td)).getTime(); // UTC midnight of JST-today
  const yesterdayStr = new Date(jstTodayMs - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // ── チーム別集計 ────────────────────────────────────────────────
  // 各Tutorの本日・前日ステータスを計算するヘルパー
  // status: 'submitted' | 'unsubmitted' | 'no_lesson'
  function getDayStatus(submitted, hasLesson) {
    if (!hasLesson) return 'no_lesson';
    return submitted ? 'submitted' : 'unsubmitted';
  }

  const teams = [...new Set(displayTutors.map(t => t.team || '未設定'))].sort();
  const teamStats = teams.map(team => {
    const members = displayTutors.filter(t => (t.team || '未設定') === team);
    const todayCount     = { submitted: 0, unsubmitted: 0, no_lesson: 0 };
    const yesterdayCount = { submitted: 0, unsubmitted: 0, no_lesson: 0 };
    members.forEach(t => {
      todayCount[getDayStatus(t.today_submitted, t.today_has_lesson)]++;
      yesterdayCount[getDayStatus(t.yesterday_submitted, t.yesterday_has_lesson)]++;
    });
    return { team, todayCount, yesterdayCount, total: members.length };
  });

  // 全体集計
  const totalToday     = { submitted: 0, unsubmitted: 0, no_lesson: 0 };
  const totalYesterday = { submitted: 0, unsubmitted: 0, no_lesson: 0 };
  displayTutors.forEach(t => {
    totalToday[getDayStatus(t.today_submitted, t.today_has_lesson)]++;
    totalYesterday[getDayStatus(t.yesterday_submitted, t.yesterday_has_lesson)]++;
  });

  // 集計パネルHTML生成
  function statBadge(label, count, colorClass) {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold ${colorClass}">${label} ${count}</span>`;
  }
  function teamStatRow(label, todayCnt, yesterdayCnt, total, isTotal) {
    const rowBg = isTotal ? 'bg-purple-50 font-bold' : 'bg-white';
    return `
      <tr class="${rowBg} border-b border-gray-100">
        <td class="px-3 py-2 text-sm ${isTotal ? 'text-purple-700 font-bold' : 'text-gray-700'} whitespace-nowrap">${label}<span class="ml-1 text-xs text-gray-400">(${total}名)</span></td>
        <td class="px-3 py-2 text-center">
          <div class="flex flex-wrap gap-1 justify-center">
            ${statBadge('提出済', todayCnt.submitted, 'bg-green-100 text-green-700')}
            ${statBadge('未提出', todayCnt.unsubmitted, 'bg-red-100 text-red-700')}
            ${statBadge('レッスンなし', todayCnt.no_lesson, 'bg-gray-100 text-gray-500')}
          </div>
        </td>
        <td class="px-3 py-2 text-center">
          <div class="flex flex-wrap gap-1 justify-center">
            ${statBadge('提出済', yesterdayCnt.submitted, 'bg-green-100 text-green-700')}
            ${statBadge('未提出', yesterdayCnt.unsubmitted, 'bg-red-100 text-red-700')}
            ${statBadge('レッスンなし', yesterdayCnt.no_lesson, 'bg-gray-100 text-gray-500')}
          </div>
        </td>
      </tr>
    `;
  }

  const teamStatsHtml = `
    <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden mb-6">
      <div class="px-4 py-3 bg-gray-50 border-b border-gray-200">
        <h3 class="text-sm font-bold text-gray-700"><i class="fas fa-chart-bar mr-2 text-purple-500"></i>チーム別集計</h3>
      </div>
      <div class="overflow-x-auto">
        <table class="min-w-full">
          <thead>
            <tr class="bg-gray-50 border-b border-gray-200">
              <th class="px-3 py-2 text-left text-xs font-medium text-gray-500 uppercase">チーム</th>
              <th class="px-3 py-2 text-center text-xs font-medium text-gray-500 uppercase">本日 (${todayStr.replace(/-/g, '/')})</th>
              <th class="px-3 py-2 text-center text-xs font-medium text-gray-500 uppercase">前日 (${yesterdayStr.replace(/-/g, '/')})</th>
            </tr>
          </thead>
          <tbody>
            ${teamStatRow('合計', totalToday, totalYesterday, displayTutors.length, true)}
            ${teamStats.map(s => teamStatRow(s.team, s.todayCount, s.yesterdayCount, s.total, false)).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;

  container.innerHTML = `
    <div class="p-6">
      <div class="flex items-center justify-between mb-6">
        <h2 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-clipboard-list mr-2 text-purple-600"></i>日報管理
          <span class="text-sm font-normal text-gray-500 ml-2">（役職: クルーのみ表示）</span>
        </h2>
        <div class="flex items-center gap-4">
          ${toggleHtml}
          <div class="text-sm text-gray-500">本日: ${todayStr.replace(/-/g, '/')}</div>
        </div>
      </div>

      ${teamStatsHtml}

      <!-- Tutor一覧テーブル -->
      <div class="bg-white rounded-xl shadow-sm border border-gray-200 overflow-hidden">
        <table class="min-w-full divide-y divide-gray-200">
          <thead class="bg-gray-50">
            <tr>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Tutor名</th>
              <th class="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">所属チーム</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">最新提出日</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">本日提出</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">前日提出</th>
              <th class="px-4 py-3 text-center text-xs font-medium text-gray-500 uppercase tracking-wider">操作</th>
            </tr>
          </thead>
          <tbody class="bg-white divide-y divide-gray-200">
            ${displayTutors.length === 0 ? `
              <tr><td colspan="6" class="px-4 py-8 text-center text-gray-400">Tutorが見つかりません</td></tr>
            ` : displayTutors.map(t => {
              const todayStatus     = getDayStatus(t.today_submitted,     t.today_has_lesson);
              const yesterdayStatus  = getDayStatus(t.yesterday_submitted,  t.yesterday_has_lesson);
              const latestDate = t.latest_report_date
                ? t.latest_report_date.slice(0, 10).replace(/-/g, '/')
                : '-';
              const canClick = !isCrew || t.tutor_name === (currentUser.tutorName || currentUser.email);

              function dayBadge(status) {
                if (status === 'submitted')   return '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800"><i class="fas fa-check mr-1"></i>提出済み</span>';
                if (status === 'unsubmitted') return '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800"><i class="fas fa-times mr-1"></i>未提出</span>';
                return '<span class="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-500"><i class="fas fa-minus mr-1"></i>レッスンなし</span>';
              }

              return `
                <tr class="hover:bg-gray-50">
                  <td class="px-4 py-3 text-sm font-semibold">
                    ${canClick
                      ? `<button class="text-purple-600 hover:underline" data-daily-history-action="open" data-daily-tutor-id="${t.tutor_id}" data-daily-tutor-name="${escapeHtml(t.tutor_name).replace(/"/g, '&quot;')}">
                           ${t.tutor_name}
                         </button>`
                      : `<span class="text-gray-500">${t.tutor_name}</span>`
                    }
                  </td>
                  <td class="px-4 py-3 text-sm text-gray-700">${t.team || '-'}</td>
                  <td class="px-4 py-3 text-sm text-center text-gray-700">${latestDate}</td>
                  <td class="px-4 py-3 text-center">${dayBadge(todayStatus)}</td>
                  <td class="px-4 py-3 text-center">${dayBadge(yesterdayStatus)}</td>
                  <td class="px-4 py-3 text-center">
                    <button data-daily-prepare-action="open" data-daily-prepare-id="${t.tutor_id}" data-daily-prepare-name="${escapeHtml(t.tutor_name).replace(/"/g, '&quot;')}"
                            class="px-3 py-1.5 bg-purple-600 text-white text-xs font-semibold rounded-lg hover:bg-purple-700 transition">
                      <i class="fas fa-pen mr-1"></i>日報提出
                    </button>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <!-- 日報提出モーダル -->
    <div id="dailyReportModal" class="fixed inset-0 z-50 hidden flex items-center justify-center bg-black/50 p-4">
      <div class="bg-white rounded-2xl shadow-2xl w-full max-w-lg">
        <div class="flex items-center justify-between px-6 py-4 border-b">
          <h3 class="text-lg font-bold text-gray-800"><i class="fas fa-pen mr-2 text-purple-600"></i>日報提出</h3>
          <button data-daily-prepare-action="close" class="text-gray-400 hover:text-gray-600 text-xl">&times;</button>
        </div>
        <div class="px-6 py-5 space-y-4">
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">Tutor名</label>
            <div id="drModalTutorName" class="text-sm text-gray-800 font-semibold"></div>
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-2">日付 <span class="text-red-500">*</span></label>
            <!-- 日付クイック選択ボタン -->
            <div id="drDateQuickBtns" class="flex gap-2 mb-2"></div>
            <input id="drModalDate" type="date"
                   class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent" />
          </div>
          <div>
            <label class="block text-sm font-medium text-gray-700 mb-1">
              業務で意識したこと・振り返り <span class="text-red-500">*</span>
            </label>
            <textarea id="drModalContent" rows="6"
                      placeholder="本日の業務で意識したこと、うまくいったこと、改善点などを記入してください..."
                      class="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent resize-none"></textarea>
          </div>
        </div>
        <div class="px-6 py-4 border-t flex gap-3 justify-end">
          <button data-daily-prepare-action="close"
                  class="px-4 py-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 transition">キャンセル</button>
          <button id="drModalSubmitBtn" onclick="submitDailyReport()"
                  class="px-4 py-2 text-sm font-semibold text-white bg-purple-600 rounded-lg hover:bg-purple-700 transition">
            <i class="fas fa-paper-plane mr-1"></i>提出する
          </button>
        </div>
      </div>
    </div>

    <!-- 日報履歴モーダル -->
    <div id="dailyReportHistoryModal" class="fixed inset-0 z-50 hidden flex items-center justify-center bg-black/50 p-4">
      <div class="bg-white rounded-2xl shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div class="flex items-center justify-between px-6 py-4 border-b flex-shrink-0">
          <h3 id="drHistoryTitle" class="text-lg font-bold text-gray-800"></h3>
          <button data-daily-history-action="close" class="text-gray-400 hover:text-gray-600 text-xl">&times;</button>
        </div>
        <div id="drHistoryBody" class="overflow-y-auto flex-1 px-6 py-4 space-y-4"></div>
        <div id="drHistoryPager" class="px-6 py-3 border-t flex-shrink-0 flex justify-center gap-3"></div>
      </div>
    </div>
  `;
}

// ─── 日報提出モーダル ─────────────────────────────────────────────────────────
let _drCurrentTutorId   = null;
let _drCurrentTutorName = null;

let dailyReportModalGeneration = 0;
const dailyReportPendingWrites = new Set();
const dailyReportBusyOwners = new WeakMap();
function dailyReportWriteView() {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !currentUser || !['admin', 'leader', 'crew'].includes(currentUser.role) || currentPage !== 'daily-reports') return null;
  const state = { root, token: sessionToken, userId: currentUser.id, role: currentUser.role };
  state.current = () => sessionToken === state.token && currentUser?.id === state.userId && currentUser?.role === state.role &&
    currentPage === 'daily-reports' && document.getElementById('content') === root;
  return state;
}
function beginDailyReportWrite(state, key, control) {
  if (!control || control.disabled || dailyReportPendingWrites.has(key)) return false;
  dailyReportPendingWrites.add(key);
  dailyReportBusyOwners.set(control, state);
  control.disabled = true;
  state.finish = () => {
    dailyReportPendingWrites.delete(key);
    if (dailyReportBusyOwners.get(control) !== state) return;
    dailyReportBusyOwners.delete(control);
    if (state.root.contains(control)) control.disabled = false;
  };
  return true;
}

function openDailyReportModal(tutorId, tutorName, defaultDate) {
  dailyReportModalGeneration++;
  _drCurrentTutorId   = tutorId;
  _drCurrentTutorName = tutorName;

  // JST の今日・前日を正確に計算
  const todayJst     = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Tokyo' });
  const [ty, tm, td] = todayJst.split('-').map(Number);
  const yesterdayJst = new Date(Date.UTC(ty, tm - 1, td) - 24 * 60 * 60 * 1000)
                         .toISOString().slice(0, 10);

  // クイック選択ボタンを生成
  const quickBtns = document.getElementById('drDateQuickBtns');
  if (quickBtns) {
    quickBtns.innerHTML = `
      <button type="button"
        data-daily-prepare-action="date"
        class="dr-date-quick-btn flex-1 py-1.5 text-xs font-semibold border rounded-lg transition
               bg-purple-600 text-white border-purple-600"
        data-date="${todayJst}">
        今日 (${todayJst.replace(/-/g, '/')})
      </button>
      <button type="button"
        data-daily-prepare-action="date"
        class="dr-date-quick-btn flex-1 py-1.5 text-xs font-semibold border rounded-lg transition
               bg-white text-gray-600 border-gray-300 hover:bg-gray-50"
        data-date="${yesterdayJst}">
        前日 (${yesterdayJst.replace(/-/g, '/')})
      </button>
    `;
  }

  document.getElementById('drModalTutorName').textContent = tutorName;
  // デフォルトは今日（JST）
  document.getElementById('drModalDate').value    = defaultDate || todayJst;
  document.getElementById('drModalContent').value = '';
  document.getElementById('dailyReportModal').classList.remove('hidden');
}

function _drHighlightDateBtn(clickedBtn) {
  document.querySelectorAll('.dr-date-quick-btn').forEach(btn => {
    btn.className = btn.className
      .replace('bg-purple-600 text-white border-purple-600', 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50');
  });
  clickedBtn.className = clickedBtn.className
    .replace('bg-white text-gray-600 border-gray-300 hover:bg-gray-50', 'bg-purple-600 text-white border-purple-600');
}

function closeDailyReportModal() {
  dailyReportModalGeneration++;
  document.getElementById('dailyReportModal').classList.add('hidden');
}

async function submitDailyReport() {
  const state = dailyReportWriteView();
  const modal = document.getElementById('dailyReportModal');
  const dateInput = document.getElementById('drModalDate');
  const contentInput = document.getElementById('drModalContent');
  const btn = document.getElementById('drModalSubmitBtn');
  const tutorId = _drCurrentTutorId, generation = dailyReportModalGeneration;
  if (!state || !modal || !state.root.contains(modal) || modal.classList.contains('hidden') ||
      !dateInput || !contentInput || !btn || ![dateInput, contentInput, btn].every(node => modal.contains(node)) || !dailyHistoryTutorAllowed(tutorId)) return;
  const date = dateInput.value.trim(), content = contentInput.value.trim();
  if (!date) { showNotification('日付を選択してください', 'error'); return; }
  if (!content) { showNotification('内容を入力してください', 'error'); return; }
  const current = () => state.current() && generation === dailyReportModalGeneration && _drCurrentTutorId === tutorId &&
    document.getElementById('dailyReportModal') === modal && !modal.classList.contains('hidden') &&
    document.getElementById('drModalSubmitBtn') === btn && document.getElementById('drModalDate') === dateInput && document.getElementById('drModalContent') === contentInput &&
    dateInput.value.trim() === date && contentInput.value.trim() === content && dailyHistoryTutorAllowed(tutorId);
  if (!beginDailyReportWrite(state, JSON.stringify(['report', state.userId, tutorId, date]), btn)) return;
  const original = btn.innerHTML;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>提出中...';
  try {
    const res = await axios.post('/api/daily-reports', { tutor_id: tutorId, report_date: date, content },
      { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error('Daily report rejected');
    closeDailyReportModal();
    showNotification('日報を提出しました', 'success');
    const closedGeneration = dailyReportModalGeneration;
    await renderDailyReportsPage(() => state.current() && dailyReportModalGeneration === closedGeneration);
  } catch {
    if (!current()) return;
    console.error('[DailyReports] submit error');
    showNotification('提出に失敗しました', 'error');
  } finally {
    if (dailyReportBusyOwners.get(btn) === state && state.root.contains(btn)) btn.innerHTML = original;
    state.finish();
  }
}

// ─── 日報履歴モーダル ─────────────────────────────────────────────────────────
const DR_PAGE_SIZE = 5;
let dailyReportHistoryReadId = 0;

function dailyReportHistoryView(tutorId, allowHidden = false) {
  const root = document.getElementById('content');
  const ids = ['dailyReportHistoryModal', 'drHistoryTitle', 'drHistoryBody', 'drHistoryPager'];
  const [modal, title, body, pager] = ids.map(id => document.getElementById(id));
  if (!Number.isSafeInteger(Number(tutorId)) || Number(tutorId) <= 0 || Number(tutorId) > 2147483647 ||
      !sessionToken || !currentUser || !['admin', 'leader', 'crew'].includes(currentUser.role) || currentPage !== 'daily-reports' ||
      !dailyHistoryTutorAllowed(tutorId) || !root || !modal || ![title, body, pager].every(node => node && modal.contains(node)) ||
      !root.contains(modal) || (!allowHidden && modal.classList.contains('hidden'))) return null;
  const state = { root, modal, title, body, pager, token: sessionToken, userId: currentUser.id, role: currentUser.role };
  state.current = () => sessionToken === state.token && currentUser?.id === state.userId && currentUser?.role === state.role &&
    currentPage === 'daily-reports' && dailyHistoryTutorAllowed(tutorId) && String(dailyReportViewTutorId) === String(tutorId) &&
    document.getElementById('content') === root && ids.every((id, index) => document.getElementById(id) === [modal, title, body, pager][index]) &&
    root.contains(modal) && [title, body, pager].every(node => modal.contains(node)) && !modal.classList.contains('hidden');
  return state;
}

async function openDailyReportHistory(tutorId, tutorName) {
  const state = dailyReportHistoryView(tutorId, true);
  if (!state) return;
  dailyReportViewTutorId = tutorId;
  dailyReportHistory = null;
  state.title.innerHTML =
    `<i class="fas fa-history mr-2 text-purple-600"></i>${escapeHtml(tutorName)} の日報履歴`;
  state.modal.classList.remove('hidden');
  state.pager.innerHTML = '';
  state.body.innerHTML =
    '<div class="text-center py-8 text-gray-400"><i class="fas fa-spinner fa-spin text-2xl"></i></div>';
  await loadDailyReportHistory(tutorId, 0);
}

function closeDailyReportHistory() {
  dailyReportHistoryReadId++;
  document.getElementById('dailyReportHistoryModal').classList.add('hidden');
  dailyReportViewTutorId = null;
  dailyReportHistory     = null;
}

async function loadDailyReportHistory(tutorId, offset) {
  const requestId = ++dailyReportHistoryReadId;
  const state = dailyReportHistoryView(tutorId);
  if (!state || !state.current() || !Number.isSafeInteger(offset) || offset < 0) return;
  const current = () => state.current() && requestId === dailyReportHistoryReadId;
  try {
    const res = await axios.get(`/api/daily-reports/tutor/${encodeURIComponent(tutorId)}`, {
      params: { limit: DR_PAGE_SIZE, offset }, headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!current()) return;
    if (!res.data.success) throw new Error(res.data.error);

    dailyReportHistory = {
      tutorId,
      reports: res.data.data,
      total:   res.data.total,
      offset:  res.data.offset
    };

    _renderDailyReportHistoryBody();
    _renderDailyReportHistoryPager();
  } catch {
    if (!current()) return;
    console.error('[DailyReports] load history error');
    dailyReportHistory = null;
    state.pager.innerHTML = '';
    state.body.innerHTML =
      '<div class="text-center py-8 text-red-400">読み込みに失敗しました</div>';
  }
}

function _renderDailyReportHistoryBody() {
  const body    = document.getElementById('drHistoryBody');
  const reports = dailyReportHistory?.reports || [];
  const isAdminOrLeader = currentUser && (currentUser.role === 'admin' || currentUser.role === 'leader');

  if (reports.length === 0) {
    body.innerHTML = '<div class="text-center py-8 text-gray-400">日報がまだありません</div>';
    return;
  }

  body.innerHTML = reports.map(r => {
    const dateStr = r.report_date ? r.report_date.slice(0, 10).replace(/-/g, '/') : '-';
    const submittedAt = r.submitted_at
      ? new Date(r.submitted_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })
      : '';

    const commentsHtml = (r.comments || []).map(cm => {
      const cmTime = cm.created_at
        ? new Date(cm.created_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit' })
        : '';
      return `
        <div class="flex gap-2 items-start group" id="drComment-${cm.id}">
          <div class="flex-1 bg-blue-50 rounded-lg px-3 py-2 text-sm">
            <div class="flex items-center gap-2 mb-1">
              <span class="font-semibold text-blue-800">${escapeHtml(cm.commenter_name || cm.email || '-')}</span>
              <span class="text-xs text-gray-400">${cmTime}</span>
            </div>
            <div class="text-gray-700 whitespace-pre-wrap">${escapeHtml(cm.content)}</div>
          </div>
          ${isAdminOrLeader ? `
            <button onclick="deleteDailyReportComment(${cm.id}, ${r.id})"
                    class="opacity-0 group-hover:opacity-100 transition text-red-400 hover:text-red-600 text-xs mt-1">
              <i class="fas fa-trash"></i>
            </button>
          ` : ''}
        </div>
      `;
    }).join('');

    return `
      <div class="border border-gray-200 rounded-xl p-4 bg-gray-50" id="drReport-${r.id}">
        <div class="flex items-start justify-between mb-2">
          <div>
            <span class="text-base font-bold text-gray-800">${dateStr}</span>
            <span class="ml-2 text-xs text-gray-400">提出: ${submittedAt}</span>
          </div>
          ${isAdminOrLeader ? `
            <button onclick="deleteDailyReport(${r.id})"
                    class="text-red-400 hover:text-red-600 text-xs ml-2">
              <i class="fas fa-trash mr-1"></i>削除
            </button>
          ` : ''}
        </div>
        <div class="text-sm text-gray-700 whitespace-pre-wrap mb-3 bg-white rounded-lg p-3 border border-gray-100">${escapeHtml(r.content)}</div>

        <!-- コメント一覧 -->
        <div class="space-y-2" id="drComments-${r.id}">
          ${commentsHtml}
        </div>

        <!-- コメント入力 -->
        <div class="mt-3 flex gap-2">
          <textarea id="drCommentInput-${r.id}" rows="2" placeholder="コメントを入力..."
                    class="flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:ring-2 focus:ring-purple-500 focus:border-transparent resize-none"></textarea>
          <button onclick="submitDailyReportComment(${r.id})"
                  class="px-3 py-1.5 bg-purple-600 text-white text-xs font-semibold rounded-lg hover:bg-purple-700 transition self-end">
            <i class="fas fa-paper-plane mr-1"></i>送信
          </button>
        </div>
      </div>
    `;
  }).join('');
}

function _renderDailyReportHistoryPager() {
  const pager  = document.getElementById('drHistoryPager');
  const { total, offset } = dailyReportHistory || { total: 0, offset: 0 };
  const currentPageIdx = Math.floor(offset / DR_PAGE_SIZE);
  const totalPages     = Math.ceil(total / DR_PAGE_SIZE);

  if (totalPages <= 1) { pager.innerHTML = ''; return; }

  pager.innerHTML = `
    <button data-daily-history-action="page" data-daily-tutor-id="${dailyReportViewTutorId}" data-daily-offset="${Math.max(0, offset - DR_PAGE_SIZE)}"
            ${currentPageIdx === 0 ? 'disabled' : ''}
            class="px-3 py-1 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 disabled:opacity-40 disabled:cursor-not-allowed">
      <i class="fas fa-chevron-left"></i> 前
    </button>
    <span class="text-sm text-gray-500 self-center">${currentPageIdx + 1} / ${totalPages}</span>
    <button data-daily-history-action="page" data-daily-tutor-id="${dailyReportViewTutorId}" data-daily-offset="${offset + DR_PAGE_SIZE}"
            ${currentPageIdx >= totalPages - 1 ? 'disabled' : ''}
            class="px-3 py-1 text-sm bg-gray-100 text-gray-700 rounded-lg hover:bg-gray-200 disabled:opacity-40 disabled:cursor-not-allowed">
      次 <i class="fas fa-chevron-right"></i>
    </button>
  `;
}

// ─── コメント投稿 ─────────────────────────────────────────────────────────────
async function submitDailyReportComment(reportId) {
  const state = dailyReportWriteView();
  const modal = document.getElementById('dailyReportHistoryModal');
  const history = dailyReportHistory, tutorId = dailyReportViewTutorId;
  const input = document.getElementById(`drCommentInput-${reportId}`);
  const container = document.getElementById(`drComments-${reportId}`);
  if (!state || !Number.isSafeInteger(Number(reportId)) || Number(reportId) <= 0 || !modal || !state.root.contains(modal) ||
      modal.classList.contains('hidden') || !history || String(history.tutorId) !== String(tutorId) || !dailyHistoryTutorAllowed(tutorId) ||
      !history.reports.some(report => Number(report.id) === Number(reportId)) || !input || !container || !modal.contains(input) || !modal.contains(container)) return;
  const content = input.value.trim();
  if (!content) { showNotification('コメントを入力してください', 'error'); return; }
  const current = () => state.current() && dailyReportHistory === history && dailyReportViewTutorId === tutorId && dailyHistoryTutorAllowed(tutorId) &&
    document.getElementById('dailyReportHistoryModal') === modal && !modal.classList.contains('hidden') &&
    document.getElementById(`drCommentInput-${reportId}`) === input && document.getElementById(`drComments-${reportId}`) === container && input.value.trim() === content;
  if (!beginDailyReportWrite(state, JSON.stringify(['comment', state.userId, reportId]), input)) return;
  try {
    const res = await axios.post(`/api/daily-reports/${reportId}/comments`, {
      user_id: state.userId,
      content
    }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (!res.data.success) throw new Error(res.data.error);

    dailyReportHistoryReadId++;
    input.value = '';
    // コメント欄を再追加
    const cm     = res.data.data;
    const cmTime = new Date(cm.created_at).toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit'
    });
    const isAdminOrLeader = currentUser.role === 'admin' || currentUser.role === 'leader';
    const cmHtml = `
      <div class="flex gap-2 items-start group" id="drComment-${cm.id}">
        <div class="flex-1 bg-blue-50 rounded-lg px-3 py-2 text-sm">
          <div class="flex items-center gap-2 mb-1">
            <span class="font-semibold text-blue-800">${escapeHtml(cm.commenter_name || '-')}</span>
            <span class="text-xs text-gray-400">${cmTime}</span>
          </div>
          <div class="text-gray-700 whitespace-pre-wrap">${escapeHtml(cm.content)}</div>
        </div>
        ${isAdminOrLeader ? `
          <button onclick="deleteDailyReportComment(${cm.id}, ${reportId})"
                  class="opacity-0 group-hover:opacity-100 transition text-red-400 hover:text-red-600 text-xs mt-1">
            <i class="fas fa-trash"></i>
          </button>
        ` : ''}
      </div>
    `;
    container.insertAdjacentHTML('beforeend', cmHtml);
    showNotification('コメントを送信しました', 'success');
  } catch {
    if (!current()) return;
    console.error('[DailyReports] comment error');
    showNotification('コメントの送信に失敗しました', 'error');
  } finally { state.finish(); }
}

// ─── 日報削除 ─────────────────────────────────────────────────────────────────
function dailyReportDeleteContext(reportId, commentId = null) {
  const state = dailyReportHistoryView(dailyReportViewTutorId);
  if (!state || !state.current() || !['admin', 'leader'].includes(state.role) || !dailyReportHistory ||
      String(dailyReportHistory.tutorId) !== String(dailyReportViewTutorId) ||
      !Number.isSafeInteger(Number(reportId)) || Number(reportId) <= 0 || Number(reportId) > 2147483647) return null;
  const history = dailyReportHistory;
  const report = history.reports.find(row => Number(row.id) === Number(reportId));
  const row = document.getElementById(`drReport-${reportId}`);
  if (!report || !row || !state.modal.contains(row)) return null;
  let target = row;
  if (commentId !== null) {
    if (!Number.isSafeInteger(Number(commentId)) || Number(commentId) <= 0 || Number(commentId) > 2147483647) return null;
    target = document.getElementById(`drComment-${commentId}`);
    if (!target || !row.contains(target)) return null;
  }
  const control = target.querySelector(commentId === null ? 'button[onclick^="deleteDailyReport("]' : 'button[onclick^="deleteDailyReportComment("]');
  if (!control || control.disabled) return null;
  const viewCurrent = state.current;
  state.current = () => viewCurrent() && dailyReportHistory === history && history.reports.includes(report) &&
    document.getElementById(`drReport-${reportId}`) === row && state.modal.contains(row) && row.contains(target) && target.contains(control) &&
    (commentId === null || document.getElementById(`drComment-${commentId}`) === target);
  return { state, history, report, target, control };
}

async function deleteDailyReport(reportId) {
  const context = dailyReportDeleteContext(reportId);
  if (!context) return;
  const { state, history, target, control } = context;
  // Serialize deletion with comment submissions on this displayed report.
  const key = JSON.stringify(['comment', state.userId, reportId]);
  if (dailyReportPendingWrites.has(key)) return;
  if (!confirm('この日報を削除しますか？')) return;
  if (!state.current() || !beginDailyReportWrite(state, key, control)) return;
  try {
    const res = await axios.delete(`/api/daily-reports/${reportId}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Daily report deletion rejected');
    dailyReportHistoryReadId++;
    target.remove();
    history.reports = history.reports.filter(row => Number(row.id) !== Number(reportId));
    history.total = Math.max(0, history.total - 1);
    showNotification('削除しました', 'success');
    _renderDailyReportHistoryPager();
  } catch {
    if (!state.current()) return;
    console.error('[DailyReports] delete report error');
    showNotification('削除に失敗しました', 'error');
  } finally { state.finish(); }
}

// ─── コメント削除 ─────────────────────────────────────────────────────────────
async function deleteDailyReportComment(commentId, reportId) {
  const context = dailyReportDeleteContext(reportId, commentId);
  if (!context) return;
  const { state, report, target, control } = context;
  const key = JSON.stringify(['comment', state.userId, reportId]);
  if (dailyReportPendingWrites.has(key)) return;
  if (!confirm('このコメントを削除しますか？')) return;
  if (!state.current() || !beginDailyReportWrite(state, key, control)) return;
  try {
    const res = await axios.delete(`/api/daily-reports/comments/${commentId}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!state.current()) return;
    if (!res.data.success) throw new Error('Daily comment deletion rejected');
    dailyReportHistoryReadId++;
    target.remove();
    if (Array.isArray(report.comments)) report.comments = report.comments.filter(comment => Number(comment.id) !== Number(commentId));
    showNotification('コメントを削除しました', 'success');
  } catch {
    if (!state.current()) return;
    console.error('[DailyReports] delete comment error');
    showNotification('コメントの削除に失敗しました', 'error');
  } finally { state.finish(); }
}

// ─── ユーティリティ（escapeHtml は既存実装を利用）
// escapeHtml is already declared at line ~11209

// ─── 日報未提出通知トグル ──────────────────────────────────────────────────────
async function toggleDailyReportReminder() {
  const newEnabled = !dailyReportReminderEnabled;
  try {
    const res = await axios.put('/api/daily-reports/reminder-setting', { enabled: newEnabled });
    if (!res.data.success) throw new Error(res.data.error);

    dailyReportReminderEnabled = newEnabled;

    // UIを即時更新
    const btn       = document.getElementById('drReminderToggle');
    const indicator = document.getElementById('drReminderIndicator');
    const label     = document.getElementById('drReminderLabel');

    if (btn) btn.className = `relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${newEnabled ? 'bg-green-500' : 'bg-gray-400'}`;
    if (indicator) indicator.className = `inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${newEnabled ? 'translate-x-6' : 'translate-x-1'}`;
    if (label) {
      label.textContent = newEnabled ? 'ON' : 'OFF';
      label.className = `text-sm font-bold ${newEnabled ? 'text-green-600' : 'text-gray-500'}`;
    }

    showNotification(`日報未提出通知を${newEnabled ? 'ON' : 'OFF'}にしました`, 'success');
  } catch (e) {
    console.error('[DailyReports] toggle reminder error:', e);
    showNotification('設定の更新に失敗しました', 'error');
  }
}

// ═══════════════════════════════════════════════════════════════
// 議事録ページ（生徒別・日付降順一覧 + 生成ボタン）
// ═══════════════════════════════════════════════════════════════

let minutesCurrentStudentId   = null;
let minutesCurrentStudentName = null;
let minutesListCache          = [];
let minutesTemplates          = [];
let minutesCurrentDetail      = null;
let minutesBackfillPollTimer  = null;

const minutesQualityMetricDefinitions = [
  { key: 'opening_anxiety_check', label: 'レッスン冒頭の不安確認', monthlyLabel: 'レッスン冒頭の不安確認実施率', targetRate: 90, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515425' },
  { key: 'anxiety_content_record', label: '不安内容の記録', monthlyLabel: '不安内容の記録率', targetRate: 90, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515426' },
  { key: 'previous_anxiety_followup', label: '前回の不安の確認', monthlyLabel: 'レッスンでの前回不安確認率', targetRate: 80, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515427' },
  { key: 'specific_praise', label: '具体的称賛', monthlyLabel: '具体的称賛の実施率', targetRate: 90, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515428' },
  { key: 'next_small_goal_setting', label: '次回レッスンまでの小目標設定', monthlyLabel: '次回小目標設定率', targetRate: 95, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515429' },
  { key: 'previous_small_goal_review', label: '前回決めた小目標の確認', monthlyLabel: 'レッスンでの小目標振り返り率', targetRate: 85, asanaUrl: 'https://app.asana.com/1/1209158858248774/task/1217705044515430' }
];

function formatMinutesLessonNumber(lessonNumber) {
  if (!lessonNumber) return '';
  const value = String(lessonNumber);
  return /^\d+$/.test(value) ? `${value}回目` : value;
}

/** 議事録ページを開く（生徒指定） */
async function openMinutesForStudent(studentId, studentName) {
  minutesCurrentStudentId   = studentId;
  minutesCurrentStudentName = studentName;
  await changePage('minutes');
}

let minutesPageRenderGeneration = 0;
async function renderMinutesPage() {
  const generation = ++minutesPageRenderGeneration, state = captureMinutesReadContext();
  if (!state) return false;
  const current = () => generation === minutesPageRenderGeneration && state.current();
  if (minutesBackfillPollTimer) {
    clearTimeout(minutesBackfillPollTimer);
    minutesBackfillPollTimer = null;
  }
  const content = state.root;
  content.innerHTML = `
    <div class="max-w-4xl mx-auto px-4 py-6">
      <div class="flex items-center gap-3 mb-6">
        ${minutesCurrentStudentId
          ? `<button data-minutes-read-action="all-students" class="text-gray-500 hover:text-gray-700">
               <i class="fas fa-arrow-left text-lg"></i>
             </button>`
          : `<button data-minutes-read-action="back-students" class="text-gray-500 hover:text-gray-700">
               <i class="fas fa-arrow-left text-lg"></i>
             </button>`
        }
        <h1 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-file-alt mr-2 text-teal-600"></i>議事録
          ${minutesCurrentStudentName
            ? `<span class="text-lg text-gray-500 ml-2">— ${escapeHtml(minutesCurrentStudentName)}様</span>`
            : ''}
        </h1>
      </div>

      <!-- 生徒絞り込み検索（常に表示） -->
      <div class="bg-white rounded-lg shadow p-4 mb-4">
        <label class="block text-sm font-semibold text-gray-700 mb-2">
          ${minutesCurrentStudentId ? '別の生徒に切り替え' : '生徒を絞り込んで表示'}
        </label>
        <div class="flex gap-2">
          <input id="minutes-student-input" type="text"
                 placeholder="学籍番号または生徒名を入力"
                 class="flex-1 border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          <button data-minutes-read-action="search"
                  class="px-4 py-2 bg-teal-600 text-white rounded-lg text-sm hover:bg-teal-700">
            <i class="fas fa-search mr-1"></i>検索
          </button>
          ${minutesCurrentStudentId
            ? `<button data-minutes-read-action="all-students"
                       class="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">
                 <i class="fas fa-times mr-1"></i>全件表示
               </button>`
            : ''}
        </div>
        <div id="minutes-student-results" class="mt-2"></div>
      </div>

      ${!minutesCurrentStudentId ? `
      <div class="bg-white rounded-lg shadow p-4 mb-4">
        <h2 class="font-semibold text-gray-700 mb-2">
          <i class="fas fa-history mr-2 text-teal-500"></i>未生成議事録の再処理
        </h2>
        <p class="text-xs text-gray-500 mb-3">
          指定期間の実施済みレッスンを確認し、議事録がないものだけを生成します。既存本文は上書きせず、未評価の品質評価だけ再試行します。
        </p>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label class="block text-xs text-gray-500 mb-1">開始日</label>
            <input id="minutes-backfill-start" type="date" value="${getMinutesDateDaysAgoJST(180)}"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">終了日</label>
            <input id="minutes-backfill-end" type="date" value="${getTodayJST()}"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
          <div class="flex items-end">
            <button id="minutes-backfill-btn" onclick="startMinutesBackfillFromPage()"
                    class="w-full px-4 py-2 bg-amber-600 text-white rounded-lg text-sm font-semibold hover:bg-amber-700 flex items-center justify-center gap-2">
              <i class="fas fa-play"></i>未生成分を再処理
            </button>
          </div>
        </div>
        <div id="minutes-backfill-status" class="mt-3 text-sm text-gray-500">状態を確認中...</div>
      </div>
      ` : ''}

      <!-- 議事録生成パネル（生徒選択時のみ） -->
      ${minutesCurrentStudentId ? `
      <div class="bg-white rounded-lg shadow p-4 mb-4">
        <h2 class="font-semibold text-gray-700 mb-3"><i class="fas fa-magic mr-2 text-teal-500"></i>新しい議事録を生成</h2>
        <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          <div>
            <label class="block text-xs text-gray-500 mb-1">レッスン日</label>
            <input id="minutes-gen-date" type="date" value="${getTodayJST()}"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
          <div>
            <label class="block text-xs text-gray-500 mb-1">レッスン番号（任意）</label>
            <input id="minutes-gen-number" type="text" placeholder="例: 5 / Pro_バズ_1"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
          <div class="flex items-end">
            <button id="minutes-gen-btn" onclick="generateMinutes()"
                    class="w-full px-4 py-2 bg-teal-600 text-white rounded-lg text-sm font-semibold hover:bg-teal-700 flex items-center justify-center gap-2">
              <i class="fas fa-robot"></i>AI生成
            </button>
          </div>
        </div>
        <div id="minutes-gen-status" class="mt-2 text-sm text-gray-500 hidden"></div>
      </div>
      ` : ''}

      <!-- テンプレート設定リンク -->
      <div class="flex justify-end mb-3">
        <button data-minutes-template-action="open"
                class="text-xs text-teal-600 hover:text-teal-800 flex items-center gap-1">
          <i class="fas fa-cog"></i>テンプレート設定
        </button>
      </div>

      <!-- 議事録一覧 -->
      <div id="minutes-list-container">
        <div class="text-center py-8 text-gray-400">
          <i class="fas fa-spinner fa-spin text-2xl mb-2"></i>
          <p>読み込み中...</p>
        </div>
      </div>
    </div>

    <!-- 議事録詳細モーダル -->
    <div id="minutes-detail-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center p-4">
      <div class="bg-white rounded-xl shadow-xl w-full max-w-3xl max-h-[90vh] flex flex-col">
        <div class="flex items-center justify-between px-6 py-4 border-b">
          <h3 class="text-lg font-bold text-gray-800" id="minutes-modal-title">議事録</h3>
          <button data-minutes-read-action="close-detail" class="text-gray-400 hover:text-gray-600"><i class="fas fa-times text-xl"></i></button>
        </div>
        <div class="flex border-b px-6 pt-3 gap-2">
          <button id="minutes-detail-tab-text" data-minutes-read-action="detail-tab" data-minutes-tab="text"
                  class="px-4 py-2 text-sm font-semibold border-b-2 border-teal-600 text-teal-700">
            <i class="fas fa-file-alt mr-1"></i>議事録本文
          </button>
          <button id="minutes-detail-tab-quality" data-minutes-read-action="detail-tab" data-minutes-tab="quality"
                  class="px-4 py-2 text-sm font-semibold border-b-2 border-transparent text-gray-500 hover:text-gray-700">
            <i class="fas fa-clipboard-check mr-1"></i>品質評価
          </button>
        </div>
        <div class="flex-1 overflow-y-auto px-6 py-4">
          <div id="minutes-detail-panel-text">
            <textarea id="minutes-modal-text" rows="24"
                      class="w-full border rounded-lg px-3 py-2 text-sm font-mono focus:ring-2 focus:ring-teal-400 resize-y"></textarea>
          </div>
          <div id="minutes-detail-panel-quality" class="hidden"></div>
        </div>
        <div class="px-6 py-3 border-t flex gap-2 justify-end">
          <button id="minutes-modal-save-btn" onclick="saveMinutesEdit()" class="px-4 py-2 bg-teal-600 text-white rounded-lg text-sm hover:bg-teal-700">
            <i class="fas fa-save mr-1"></i>保存
          </button>
          <button data-minutes-read-action="close-detail" class="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">閉じる</button>
        </div>
      </div>
    </div>

    <!-- テンプレートモーダル -->
    <div id="minutes-template-modal" class="fixed inset-0 bg-black bg-opacity-50 z-50 hidden flex items-center justify-center p-4">
      <div class="bg-white rounded-xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div class="flex items-center justify-between px-6 py-4 border-b">
          <h3 class="text-lg font-bold text-gray-800"><i class="fas fa-cog mr-2 text-teal-600"></i>議事録テンプレート設定</h3>
          <button data-minutes-template-action="close" class="text-gray-400 hover:text-gray-600"><i class="fas fa-times text-xl"></i></button>
        </div>
        <div class="flex-1 overflow-y-auto px-6 py-4">
          <p class="text-xs text-gray-500 mb-3">
            使用できるプレースホルダー：{{student_name}} {{student_id}} {{lesson_date}} {{lesson_number}} {{lesson_number_display}} {{today_lesson_content}} {{next_lesson_content}} {{summary}} {{notes}}
          </p>
          <div id="minutes-template-editor">読み込み中...</div>
        </div>
        <div class="px-6 py-3 border-t flex gap-2 justify-end">
          <button id="minutes-template-save-btn" data-minutes-template-action="save" disabled class="px-4 py-2 bg-teal-600 text-white rounded-lg text-sm hover:bg-teal-700">
            <i class="fas fa-save mr-1"></i>保存
          </button>
          <button data-minutes-template-action="close" class="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">閉じる</button>
        </div>
      </div>
    </div>
  `;

  // 生徒指定あり・なし問わず一覧をロード
  const loaded = await loadMinutesList(current);
  if (loaded === false || !current()) return false;
  if (!state.studentId) await loadMinutesBackfillStatus(current);
  return current();
}

function getTodayJST() {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return jst.toISOString().slice(0, 10);
}

function getMinutesDateDaysAgoJST(daysAgo) {
  const now = new Date();
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  jst.setUTCDate(jst.getUTCDate() - daysAgo);
  return jst.toISOString().slice(0, 10);
}

let minutesBackfillStatusGeneration = 0;
let minutesBackfillTimerOwner = null;
const minutesBackfillStartPending = new Set();
function captureMinutesBackfillContext(parentCurrent = () => true) {
  const root = document.getElementById('content'), container = document.getElementById('minutes-backfill-status');
  const button = document.getElementById('minutes-backfill-btn');
  if (!root || !container || !button || !root.contains(container) || !root.contains(button) || !sessionToken ||
      !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'minutes' || minutesCurrentStudentId || !parentCurrent()) return null;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role, studentName = minutesCurrentStudentName;
  const current = () => parentCurrent() && sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'minutes' && !minutesCurrentStudentId && minutesCurrentStudentName === studentName &&
    document.getElementById('content') === root && document.getElementById('minutes-backfill-status') === container &&
    document.getElementById('minutes-backfill-btn') === button && root.contains(container) && root.contains(button);
  return { root, container, button, token, userId, current, key: JSON.stringify([token, userId]) };
}
function clearMinutesBackfillPolling() {
  minutesBackfillStatusGeneration++;
  if (minutesBackfillPollTimer !== null) clearTimeout(minutesBackfillPollTimer);
  minutesBackfillPollTimer = null;
  minutesBackfillTimerOwner = null;
}
async function startMinutesBackfillFromPage() {
  const state = captureMinutesBackfillContext();
  const start = document.getElementById('minutes-backfill-start'), end = document.getElementById('minutes-backfill-end');
  if (!state || state.button.disabled || !start || !end || !state.root.contains(start) || !state.root.contains(end) || minutesBackfillStartPending.has(state.key)) return;
  const startDate = start.value, endDate = end.value;
  if (!startDate || !endDate) { showNotification('開始日と終了日を指定してください', 'error'); return; }
  const current = () => state.current() && document.getElementById('minutes-backfill-start') === start && document.getElementById('minutes-backfill-end') === end &&
    state.root.contains(start) && state.root.contains(end) && start.value === startDate && end.value === endDate;
  if (!confirm(`${startDate}〜${endDate} の未生成議事録を再処理しますか？\n文字起こしがあるレッスンではAI生成が実行されます。`) || !current() || minutesBackfillStartPending.has(state.key)) return;
  clearMinutesBackfillPolling();
  minutesBackfillStartPending.add(state.key);
  const originalHTML = state.button.innerHTML;
  let statusHandled = false;
  state.button.disabled = true;
  state.button.innerHTML = '<i class="fas fa-spinner fa-spin"></i>開始中...';
  try {
    const response = await axios.post('/api/minutes/backfill', { startDate, endDate }, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return;
    if (response.data?.success === false) throw new Error('Backfill start rejected');
    showNotification('未生成議事録の再処理を開始しました', 'success');
    minutesBackfillStartPending.delete(state.key);
    statusHandled = await loadMinutesBackfillStatus(state.current);
  } catch {
    if (!current()) return;
    showNotification('再処理を開始できませんでした', 'error');
    minutesBackfillStartPending.delete(state.key);
    statusHandled = await loadMinutesBackfillStatus(state.current);
  } finally {
    minutesBackfillStartPending.delete(state.key);
    if (!statusHandled && document.getElementById('content') === state.root && document.getElementById('minutes-backfill-btn') === state.button && state.root.contains(state.button)) {
      state.button.disabled = false; state.button.innerHTML = originalHTML;
    }
  }
}
async function loadMinutesBackfillStatus(parentCurrent = () => true) {
  const state = captureMinutesBackfillContext(parentCurrent);
  if (!state) return false;
  clearMinutesBackfillPolling();
  const generation = minutesBackfillStatusGeneration;
  const current = () => generation === minutesBackfillStatusGeneration && state.current();
  const schedulePoll = () => {
    const owner = {};
    minutesBackfillTimerOwner = owner;
    minutesBackfillPollTimer = setTimeout(() => {
      if (minutesBackfillTimerOwner !== owner || !current()) return;
      minutesBackfillPollTimer = null; minutesBackfillTimerOwner = null;
      loadMinutesBackfillStatus(parentCurrent);
    }, 5000);
  };
  try {
    const response = await axios.get('/api/minutes/backfill/status', { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return false;
    if (response.data?.success === false) throw new Error('Backfill status rejected');
    const job = response.data.data || { status: 'idle' }, progress = job.progress || {};
    if (job.status === 'running') {
      state.container.className = 'mt-3 text-sm text-blue-700';
      state.container.innerHTML = `<i class="fas fa-spinner fa-spin mr-1"></i>処理中: ${Number(progress.processed || 0)}/${Number(progress.total || 0)}件確認、${Number(progress.generated || 0)}件生成、${Number(progress.qualityUpdated || 0)}件評価更新、${Number(progress.skipped || 0)}件スキップ、${Number(progress.errors || 0)}件エラー`;
      state.button.disabled = true;
      state.button.innerHTML = '<i class="fas fa-spinner fa-spin"></i>再処理中...';
      schedulePoll();
      return true;
    }
    state.button.disabled = minutesBackfillStartPending.has(state.key);
    if (state.button.disabled) schedulePoll();
    state.button.innerHTML = '<i class="fas fa-play"></i>未生成分を再処理';
    if (job.status === 'completed') {
      const summary = job.summary || progress;
      state.container.className = 'mt-3 text-sm text-green-700';
      state.container.textContent = `完了: ${Number(summary.generated || 0)}件生成、${Number(summary.qualityUpdated || 0)}件評価更新、${Number(summary.qualityPending || 0)}件評価再試行待ち、${Number(summary.skipped || 0)}件スキップ、${Number(summary.errors || 0)}件エラー`;
      if ((await loadMinutesList(current)) === false || !current()) return false;
    } else if (job.status === 'failed') {
      state.container.className = 'mt-3 text-sm text-red-600';
      state.container.textContent = '停止: 再処理に失敗しました';
    } else {
      state.container.className = 'mt-3 text-sm text-gray-500'; state.container.textContent = '待機中';
    }
    return true;
  } catch {
    if (!current()) return false;
    state.container.className = 'mt-3 text-sm text-red-600'; state.container.textContent = '状態の取得に失敗しました';
    state.button.disabled = minutesBackfillStartPending.has(state.key);
    if (state.button.disabled) schedulePoll();
    return false;
  }
}

let minutesListReadGeneration = 0;
let minutesDetailReadGeneration = 0;
function captureMinutesReadContext() {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'minutes') return null;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const studentId = minutesCurrentStudentId, studentName = minutesCurrentStudentName;
  const current = () => sessionToken === token && currentUser?.id === userId && currentUser?.role === role &&
    currentPage === 'minutes' && document.getElementById('content') === root &&
    minutesCurrentStudentId === studentId && minutesCurrentStudentName === studentName;
  return { root, token, studentId, current };
}
async function loadMinutesList(parentCurrent = () => true) {
  const state = captureMinutesReadContext(), container = document.getElementById('minutes-list-container');
  if (!state || !container || !state.root.contains(container) || !parentCurrent()) return false;
  const generation = ++minutesListReadGeneration;
  const current = () => generation === minutesListReadGeneration && state.current() && parentCurrent() &&
    document.getElementById('minutes-list-container') === container && state.root.contains(container);
  try {
    const path = state.studentId ? `/api/minutes/list/${encodeURIComponent(state.studentId)}` : '/api/minutes/all';
    const res = await axios.get(path, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return false;
    minutesListCache = res.data.data || [];
    renderMinutesList();
    return true;
  } catch {
    if (!current()) return false;
    container.innerHTML = '<p class="text-red-500 text-sm p-4">読み込みに失敗しました</p>';
    return false;
  }
}

function renderMinutesList() {
  const container = document.getElementById('minutes-list-container');
  if (!container) return;
  if (minutesListCache.length === 0) {
    container.innerHTML = `<div class="bg-white rounded-lg shadow p-8 text-center text-gray-400">
      <i class="fas fa-file-alt text-4xl mb-2"></i><p>議事録がありません</p></div>`;
    return;
  }
  const showStudentName = !minutesCurrentStudentId; // 全件表示時は生徒名を表示
  container.innerHTML = `
    <div class="bg-white rounded-lg shadow divide-y">
      ${minutesListCache.map(m => `
        <div class="px-5 py-4 flex items-center gap-4 hover:bg-gray-50 cursor-pointer" data-minutes-read-action="detail" data-minutes-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}">
          <div class="flex-1 min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              ${showStudentName && m.student_name
                ? `<button data-minutes-read-action="select-student" data-minutes-student-id="${escapeHtml(m.student_id).replace(/"/g, '&quot;')}" data-minutes-student-name="${escapeHtml(m.student_name||'').replace(/"/g, '&quot;')}"
                          class="font-semibold text-teal-700 hover:text-teal-900 hover:underline text-sm">
                     ${escapeHtml(m.student_name)}様
                   </button>
                   <span class="text-gray-300">|</span>`
                : ''}
              <span class="font-semibold text-gray-800">${escapeHtml(m.lesson_date || '')}</span>
              ${m.lesson_number ? `<span class="text-xs bg-teal-100 text-teal-700 rounded px-2 py-0.5">${escapeHtml(formatMinutesLessonNumber(m.lesson_number))}</span>` : ''}
            </div>
            <p class="text-xs text-gray-400 mt-0.5 truncate">${escapeHtml(m.drive_file_name || '')}</p>
            <p class="text-sm text-gray-600 mt-1 line-clamp-2">${escapeHtml((m.preview || '').replace(/\n/g, ' '))}</p>
          </div>
          <div class="flex gap-2 flex-shrink-0">
            <button data-minutes-read-action="detail" data-minutes-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}"
                    class="px-3 py-1.5 bg-teal-600 text-white rounded text-xs hover:bg-teal-700">
              <i class="fas fa-eye mr-1"></i>表示
            </button>
            <button data-minutes-read-action="delete" data-minutes-id="${escapeHtml(String(m.id)).replace(/"/g, '&quot;')}"
                    class="px-3 py-1.5 bg-red-100 text-red-600 rounded text-xs hover:bg-red-200">
              <i class="fas fa-trash"></i>
            </button>
          </div>
        </div>
      `).join('')}
    </div>`;
}

let minutesEditingId = null;

async function openMinutesDetail(id, parentCurrent = () => true) {
  const state = captureMinutesReadContext(), recordId = Number(id);
  const modal = document.getElementById('minutes-detail-modal'), title = document.getElementById('minutes-modal-title');
  const text = document.getElementById('minutes-modal-text'), quality = document.getElementById('minutes-detail-panel-quality');
  if (!state || !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(recordId) || !parentCurrent() ||
      !modal || !state.root.contains(modal) || !modal.contains(title) || !modal.contains(text) || !modal.contains(quality)) return false;
  const generation = ++minutesDetailReadGeneration, cache = minutesListCache;
  const current = () => generation === minutesDetailReadGeneration && state.current() && parentCurrent() && minutesListCache === cache &&
    document.getElementById('minutes-detail-modal') === modal && state.root.contains(modal) &&
    document.getElementById('minutes-modal-title') === title && document.getElementById('minutes-modal-text') === text &&
    document.getElementById('minutes-detail-panel-quality') === quality && modal.contains(title) && modal.contains(text) && modal.contains(quality);
  try {
    const res = await axios.get(`/api/minutes/detail/${recordId}`, { headers: { Authorization: `Bearer ${state.token}` } });
    if (!current()) return false;
    const m = res.data.data;
    minutesEditingId = recordId;
    minutesCurrentDetail = m;
    title.textContent = `議事録 — ${m.lesson_date}${m.lesson_number ? ` (${formatMinutesLessonNumber(m.lesson_number)})` : ''}`;
    text.value = m.generated_text || '';
    renderMinutesQualityEvaluation(m.quality_evaluation);
    switchMinutesDetailTab('text');
    modal.classList.remove('hidden');
    return true;
  } catch {
    if (current()) showNotification('議事録の読み込みに失敗しました', 'error');
    return false;
  }
}

function closeMinutesModal() {
  minutesDetailReadGeneration++;
  document.getElementById('minutes-detail-modal')?.classList.add('hidden');
  minutesEditingId = null;
  minutesCurrentDetail = null;
}

function switchMinutesDetailTab(tab) {
  const isQuality = tab === 'quality';
  document.getElementById('minutes-detail-panel-text')?.classList.toggle('hidden', isQuality);
  document.getElementById('minutes-detail-panel-quality')?.classList.toggle('hidden', !isQuality);
  document.getElementById('minutes-modal-save-btn')?.classList.toggle('hidden', isQuality);

  const textTab = document.getElementById('minutes-detail-tab-text');
  const qualityTab = document.getElementById('minutes-detail-tab-quality');
  if (textTab && qualityTab) {
    textTab.className = `px-4 py-2 text-sm font-semibold border-b-2 ${isQuality ? 'border-transparent text-gray-500 hover:text-gray-700' : 'border-teal-600 text-teal-700'}`;
    qualityTab.className = `px-4 py-2 text-sm font-semibold border-b-2 ${isQuality ? 'border-teal-600 text-teal-700' : 'border-transparent text-gray-500 hover:text-gray-700'}`;
  }
}

function parseMinutesQualityEvaluation(evaluation) {
  if (!evaluation) return null;
  if (typeof evaluation === 'string') {
    try {
      return JSON.parse(evaluation);
    } catch (error) {
      return null;
    }
  }
  return evaluation;
}

function getMinutesQualityStatusDisplay(status) {
  if (status === 'met') {
    return { label: '達成', icon: 'fa-check-circle', badge: 'bg-green-100 text-green-700', border: 'border-green-200' };
  }
  if (status === 'not_applicable') {
    return { label: '対象外', icon: 'fa-minus-circle', badge: 'bg-gray-100 text-gray-600', border: 'border-gray-200' };
  }
  return { label: '未達成', icon: 'fa-times-circle', badge: 'bg-red-100 text-red-700', border: 'border-red-200' };
}

function renderMinutesQualityEvaluation(rawEvaluation) {
  const container = document.getElementById('minutes-detail-panel-quality');
  if (!container) return;
  const evaluation = parseMinutesQualityEvaluation(rawEvaluation);

  if (!evaluation?.metrics) {
    container.innerHTML = `
      <div class="py-12 text-center text-gray-400">
        <i class="fas fa-clipboard-check text-4xl mb-3"></i>
        <p>この議事録には品質評価データがありません。</p>
        <p class="text-xs mt-1">機能追加前の議事録は、再生成すると評価されます。</p>
      </div>`;
    return;
  }

  const legacyWarning = Number(evaluation.version || 1) < 2
    ? `<div class="mb-4 rounded-lg bg-orange-50 border border-orange-200 px-4 py-3 text-sm text-orange-800">
        <i class="fas fa-exclamation-triangle mr-1"></i>
        旧判定ロジックの結果です。Tutor月次集計には含まれません。再生成または自動再評価後に厳格評価へ更新されます。
      </div>`
    : '';

  container.innerHTML = `
    ${legacyWarning}
    <div class="mb-4 rounded-lg bg-blue-50 border border-blue-200 px-4 py-3 text-sm text-blue-800">
      <i class="fas fa-info-circle mr-1"></i>
      独立したAI監査と文字起こし原文の照合による評価結果です。
    </div>
    <div class="space-y-3">
      ${minutesQualityMetricDefinitions.map(definition => {
        const metric = evaluation.metrics[definition.key] || { status: 'not_met' };
        const display = getMinutesQualityStatusDisplay(metric.status);
        return `
          <div class="border ${display.border} rounded-lg p-4">
            <div class="flex items-start justify-between gap-3">
              <div class="font-semibold text-gray-800">${definition.label}</div>
              <span class="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs font-semibold ${display.badge}">
                <i class="fas ${display.icon}"></i>${display.label}
              </span>
            </div>
            ${metric.value ? `<div class="mt-3 text-sm"><span class="font-semibold text-gray-600">記録内容：</span>${escapeHtml(metric.value)}</div>` : ''}
            <div class="mt-2 text-sm text-gray-600">
              <span class="font-semibold">判断根拠：</span>${escapeHtml(metric.evidence || '明確な根拠なし')}
            </div>
          </div>`;
      }).join('')}
    </div>`;
}

const minutesPendingWrites = new Set();
function captureMinutesWriteView() {
  const root = document.getElementById('content');
  if (!root || !sessionToken || !['admin', 'leader'].includes(currentUser?.role) || currentPage !== 'minutes') return null;
  const token = sessionToken, userId = currentUser.id, role = currentUser.role;
  const studentId = minutesCurrentStudentId, studentName = minutesCurrentStudentName;
  return { root, token, userId, studentId, studentName, current: () => sessionToken === token && currentUser?.id === userId &&
    currentUser?.role === role && currentPage === 'minutes' && document.getElementById('content') === root &&
    minutesCurrentStudentId === studentId && minutesCurrentStudentName === studentName };
}
async function saveMinutesEdit() {
  const view = captureMinutesWriteView(), id = minutesEditingId, detail = minutesCurrentDetail;
  const modal = document.getElementById('minutes-detail-modal'), textInput = document.getElementById('minutes-modal-text');
  const button = document.getElementById('minutes-modal-save-btn');
  if (!view || !id || !detail || String(detail.id) !== String(id) || !modal || !textInput || !button || button.disabled ||
      modal.classList.contains('hidden') || button.classList.contains('hidden') || !view.root.contains(modal) || !modal.contains(textInput) || !modal.contains(button)) return;
  const text = textInput.value, key = JSON.stringify(['save', view.token, view.userId, id]);
  if (minutesPendingWrites.has(key)) return;
  const current = () => view.current() && minutesEditingId === id && minutesCurrentDetail === detail && String(detail.id) === String(id) &&
    document.getElementById('minutes-detail-modal') === modal && !modal.classList.contains('hidden') && view.root.contains(modal) &&
    document.getElementById('minutes-modal-text') === textInput && modal.contains(textInput) && textInput.value === text &&
    document.getElementById('minutes-modal-save-btn') === button && modal.contains(button);
  minutesPendingWrites.add(key); button.disabled = true;
  try {
    const res = await axios.put(`/api/minutes/${encodeURIComponent(id)}`, { generated_text: text }, { headers: { Authorization: `Bearer ${view.token}` } });
    if (!current()) return;
    if (res.data?.success === false) throw new Error('Minutes edit rejected');
    showNotification('議事録を保存しました', 'success');
    closeMinutesModal();
    const refreshCurrent = () => view.current() && document.getElementById('minutes-detail-modal') === modal &&
      view.root.contains(modal) && modal.classList.contains('hidden') && minutesEditingId === null && minutesCurrentDetail === null;
    if (refreshCurrent()) await loadMinutesList(refreshCurrent);
  } catch {
    if (current()) showNotification('議事録の保存に失敗しました', 'error');
  } finally {
    minutesPendingWrites.delete(key);
    if (document.getElementById('content') === view.root && document.getElementById('minutes-modal-save-btn') === button && view.root.contains(button)) button.disabled = false;
  }
}
async function generateMinutes() {
  const view = captureMinutesWriteView();
  const dateEl = document.getElementById('minutes-gen-date'), numberEl = document.getElementById('minutes-gen-number');
  const btn = document.getElementById('minutes-gen-btn'), status = document.getElementById('minutes-gen-status');
  if (!view || !view.studentId || !dateEl || !numberEl || !btn || !status || btn.disabled ||
      ![dateEl, numberEl, btn, status].every(node => view.root.contains(node))) return;
  const lessonDate = dateEl.value, numberValue = numberEl.value, lessonNumber = numberValue?.trim() || null;
  const editingId = minutesEditingId, detail = minutesCurrentDetail, modal = document.getElementById('minutes-detail-modal');
  const key = JSON.stringify(['generate', view.token, view.userId, view.studentId, lessonDate]);
  if (minutesPendingWrites.has(key)) return;
  const current = () => view.current() && minutesEditingId === editingId && minutesCurrentDetail === detail &&
    document.getElementById('minutes-detail-modal') === modal &&
    [['minutes-gen-date', dateEl], ['minutes-gen-number', numberEl], ['minutes-gen-btn', btn], ['minutes-gen-status', status]]
      .every(([id, node]) => document.getElementById(id) === node && view.root.contains(node)) && dateEl.value === lessonDate && numberEl.value === numberValue;
  const originalHTML = btn.innerHTML;
  minutesPendingWrites.add(key); btn.disabled = true;
  btn.innerHTML = '<i class="fas fa-spinner fa-spin mr-1"></i>生成中...';
  status.textContent = 'Google Driveから文字起こしを取得中...'; status.classList.remove('hidden');
  try {
    const res = await axios.post('/api/minutes/generate', { studentId: view.studentId, studentName: view.studentName, lessonDate, lessonNumber },
      { headers: { Authorization: `Bearer ${view.token}` }, timeout: 120000 });
    if (!current()) return;
    if (res.data?.success === false || !res.data?.data?.id) throw new Error('Minutes generation rejected');
    showNotification(res.data.warning ? studentDisplayText(res.data.warning) : '議事録を生成しました', res.data.warning ? 'warning' : 'success');
    status.classList.add('hidden');
    const loaded = await loadMinutesList(current);
    if (loaded === false || !current()) return;
    await openMinutesDetail(res.data.data.id, current);
  } catch {
    if (!current()) return;
    showNotification('議事録の生成に失敗しました', 'error');
    status.textContent = 'エラー: 議事録の生成に失敗しました';
  } finally {
    minutesPendingWrites.delete(key);
    if (document.getElementById('content') === view.root && document.getElementById('minutes-gen-btn') === btn && view.root.contains(btn)) { btn.disabled = false; btn.innerHTML = originalHTML; }
  }
}

async function deleteMinutes(id, control) {
  const view = captureMinutesWriteView(), recordId = Number(id);
  const list = document.getElementById('minutes-list-container'), cache = minutesListCache;
  const entry = cache.find(row => Number(row.id) === recordId);
  const editingId = minutesEditingId, detail = minutesCurrentDetail, modal = document.getElementById('minutes-detail-modal');
  if (!view || !/^[1-9]\d*$/.test(String(id)) || !Number.isSafeInteger(recordId) || !entry || !control || control.disabled ||
      !list || !view.root.contains(list) || !view.root.contains(control) || control.dataset.minutesReadAction !== 'delete' ||
      control.dataset.minutesId !== String(recordId)) return;
  // Share the existing edit lock so deletion and saving cannot race on the same record.
  const key = JSON.stringify(['save', view.token, view.userId, recordId]);
  if (minutesPendingWrites.has(key)) return;
  const current = () => view.current() && minutesListCache === cache && cache.includes(entry) && Number(entry.id) === recordId &&
    document.getElementById('minutes-list-container') === list && view.root.contains(list) && view.root.contains(control) &&
    control.dataset.minutesReadAction === 'delete' && control.dataset.minutesId === String(recordId) &&
    minutesEditingId === editingId && minutesCurrentDetail === detail && document.getElementById('minutes-detail-modal') === modal;
  minutesPendingWrites.add(key);
  control.disabled = true;
  try {
    if (!confirm('この議事録を削除しますか？') || !current()) return;
    const res = await axios.delete(`/api/minutes/${recordId}`, { headers: { Authorization: `Bearer ${view.token}` } });
    if (!current()) return;
    if (res.data?.success === false) throw new Error('Minutes deletion rejected');
    showNotification('削除しました', 'success');
    await loadMinutesList(current);
  } catch {
    if (current()) showNotification('削除に失敗しました', 'error');
  } finally {
    minutesPendingWrites.delete(key);
    if (document.getElementById('content') === view.root && view.root.contains(control)) control.disabled = false;
  }
}

// ── テンプレートモーダル ─────────────────────────────────────

async function showMinutesTemplateModal() {
  const state = beginMinutesTemplateView();
  if (!state) return;
  document.getElementById('minutes-template-modal').classList.remove('hidden');
  const editor = document.getElementById('minutes-template-editor');
  editor.innerHTML = '<p class="text-gray-400 text-sm">読み込み中...</p>';
  try {
    const res = await axios.get('/api/minutes/templates', {
      headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!minutesTemplateViewCurrent(state)) return;
    minutesTemplates = res.data.data || [];
    if (minutesTemplates.length === 0) {
      editor.innerHTML = '<p class="text-red-500 text-sm">テンプレートが見つかりません</p>';
      return;
    }
    const t = minutesTemplates[0];
    editor.innerHTML = `
      <input type="hidden" id="tmpl-id" value="${escapeHtml(String(t.id ?? '')).replace(/"/g, '&quot;')}">
      <div class="mb-3">
        <label class="block text-sm font-semibold text-gray-700 mb-1">テンプレート名</label>
        <input id="tmpl-name" type="text" value="${escapeHtml(t.name || '').replace(/"/g, '&quot;')}"
               class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
      </div>
      <div>
        <label class="block text-sm font-semibold text-gray-700 mb-1">テンプレート本文</label>
        <textarea id="tmpl-text" rows="18"
                  class="w-full border rounded-lg px-3 py-2 text-sm font-mono focus:ring-2 focus:ring-teal-400 resize-y">${escapeHtml(t.template_text || '')}</textarea>
      </div>`;
    state.id = String(t.id ?? '');
    state.ready = /^\d+$/.test(state.id) && Number.isSafeInteger(Number(state.id)) && Number(state.id) > 0;
    state.button.disabled = !state.ready || pendingMinutesTemplateSaves.has(state.id);
  } catch (err) {
    if (!minutesTemplateViewCurrent(state)) return;
    editor.innerHTML = '<p class="text-red-500 text-sm">テンプレートを読み込めませんでした</p>';
  }
}

function closeMinutesTemplateModal() {
  minutesTemplateView = null;
  document.getElementById('minutes-template-modal').classList.add('hidden');
}

async function saveMinutesTemplate() {
  const state = minutesTemplateView;
  if (!minutesTemplateViewCurrent(state) || !state.ready || state.saving || state.button.disabled) return;
  const id = document.getElementById('tmpl-id')?.value;
  const name = document.getElementById('tmpl-name')?.value;
  const text = document.getElementById('tmpl-text')?.value;
  if (id !== state.id || typeof name !== 'string' || typeof text !== 'string' || pendingMinutesTemplateSaves.has(id)) return;
  pendingMinutesTemplateSaves.add(id);
  state.saving = true;
  state.button.disabled = true;
  try {
    const response = await axios.put(`/api/minutes/templates/${id}`, { name, template_text: text }, {
      headers: { Authorization: `Bearer ${state.token}` }
    });
    if (!minutesTemplateViewCurrent(state)) return;
    if (!response.data.success) throw new Error('Template save failed');
    showNotification('テンプレートを保存しました', 'success');
    closeMinutesTemplateModal();
  } catch {
    if (minutesTemplateViewCurrent(state)) showNotification('テンプレートの保存に失敗しました', 'error');
  } finally {
    pendingMinutesTemplateSaves.delete(id);
    state.saving = false;
    const current = minutesTemplateView;
    if (minutesTemplateViewCurrent(current) && current.ready && current.id === id) current.button.disabled = false;
  }
}

async function minutesSearchStudent() {
  const q = document.getElementById('minutes-student-input')?.value?.trim();
  if (!q) return;
  const results = document.getElementById('minutes-student-results');
  results.innerHTML = '<p class="text-xs text-gray-400">検索中...</p>';
  // キャッシュから検索
  const matched = (students || []).filter(s =>
    s.student_id === q || (s.name || '').includes(q)
  ).slice(0, 10);
  if (matched.length === 0) {
    results.innerHTML = '<p class="text-xs text-red-500">該当する生徒が見つかりません</p>';
    return;
  }
  results.innerHTML = `<div class="flex flex-wrap gap-2 mt-1">${matched.map(s => `
    <button data-minutes-read-action="select-student" data-minutes-student-id="${escapeHtml(s.student_id).replace(/"/g, '&quot;')}" data-minutes-student-name="${escapeHtml(s.name||'').replace(/"/g, '&quot;')}"
            class="px-3 py-1 bg-teal-100 text-teal-800 rounded-full text-xs hover:bg-teal-200">
      ${escapeHtml(s.name || s.student_id)} (${escapeHtml(s.student_id)})
    </button>`).join('')}</div>`;
}

// ═══════════════════════════════════════════════════════════════
// レッスン内容管理ページ（管理者のみ）
// ═══════════════════════════════════════════════════════════════

let lessonContentsCache = [];

async function renderLessonContentsPage() {
  const content = document.getElementById('content');
  content.innerHTML = `
    <div class="max-w-3xl mx-auto px-4 py-6">
      <div class="flex items-center justify-between mb-6">
        <h1 class="text-2xl font-bold text-gray-800">
          <i class="fas fa-book-open mr-2 text-teal-600"></i>レッスン内容管理
        </h1>
        <button data-content-local-action="show-add"
                class="px-4 py-2 bg-teal-600 text-white rounded-lg text-sm font-semibold hover:bg-teal-700">
          <i class="fas fa-plus mr-1"></i>追加
        </button>
      </div>

      <!-- 追加フォーム（初期非表示） -->
      <div id="lc-add-form" class="bg-white rounded-lg shadow p-4 mb-4 hidden">
        <h2 class="font-semibold text-gray-700 mb-3">新規レッスン内容追加</h2>
        <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div>
            <label class="block text-xs text-gray-500 mb-1">レッスン番号 <span class="text-red-500">*</span></label>
            <input id="lc-new-number" type="text" placeholder="例: 1, Pro_動画_1"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
          <div class="md:col-span-3">
            <label class="block text-xs text-gray-500 mb-1">タイトル</label>
            <input id="lc-new-title" type="text" placeholder="例: 基本ポーズ練習"
                   class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400">
          </div>
        </div>
        <div class="mt-3">
          <label class="block text-xs text-gray-500 mb-1">内容詳細</label>
          <textarea id="lc-new-content" rows="4" placeholder="このレッスンで行う内容の詳細..."
                    class="w-full border rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-teal-400 resize-y"></textarea>
        </div>
        <div class="flex gap-2 mt-3">
          <button onclick="addLessonContent()" class="px-4 py-2 bg-teal-600 text-white rounded-lg text-sm hover:bg-teal-700">
            <i class="fas fa-save mr-1"></i>保存
          </button>
          <button data-content-local-action="hide-add"
                  class="px-4 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">キャンセル</button>
        </div>
      </div>

      <!-- 一覧 -->
      <div id="lc-list-container">
        <div class="text-center py-8 text-gray-400"><i class="fas fa-spinner fa-spin text-2xl"></i></div>
      </div>
    </div>
  `;
  await loadLessonContents();
}

function showAddLessonContentForm() {
  document.getElementById('lc-add-form').classList.remove('hidden');
  document.getElementById('lc-new-number').focus();
}

async function loadLessonContents() {
  const container = document.getElementById('lc-list-container');
  try {
    const res = await axios.get('/api/lesson-contents', {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    lessonContentsCache = res.data.data || [];
    renderLessonContentsList();
  } catch (err) {
    if (container) container.innerHTML = `<p class="text-red-500 text-sm p-4">読み込み失敗: ${err.message}</p>`;
  }
}

function renderLessonContentsList() {
  const container = document.getElementById('lc-list-container');
  if (!container) return;
  if (lessonContentsCache.length === 0) {
    container.innerHTML = `<div class="bg-white rounded-lg shadow p-8 text-center text-gray-400">
      <i class="fas fa-book-open text-4xl mb-2"></i><p>レッスン内容が登録されていません</p></div>`;
    return;
  }
  container.innerHTML = `
    <div class="bg-white rounded-lg shadow divide-y">
      ${lessonContentsCache.map(lc => {
        const lessonNumber = escapeHtml(String(lc.lesson_number)).replace(/"/g, '&quot;');
        return `
        <div class="px-5 py-4" id="lc-row-${lessonNumber}">
          <div class="flex items-start gap-3">
            <span class="flex-shrink-0 w-10 h-10 bg-teal-100 text-teal-700 rounded-full flex items-center justify-center font-bold text-sm">
              ${lessonNumber}
            </span>
            <div class="flex-1 min-w-0">
              <div id="lc-view-${lessonNumber}">
                <p class="font-semibold text-gray-800">${escapeHtml(lc.title || `レッスン${lc.lesson_number}`)}</p>
                <p class="text-sm text-gray-600 mt-1 whitespace-pre-wrap">${escapeHtml(lc.content || '')}</p>
              </div>
              <div id="lc-edit-${lessonNumber}" class="hidden">
                <input id="lc-edit-title-${lessonNumber}" type="text" value="${escapeHtml(lc.title || '').replace(/"/g, '&quot;')}"
                       class="w-full border rounded px-2 py-1 text-sm mb-2 focus:ring-2 focus:ring-teal-400">
                <textarea id="lc-edit-content-${lessonNumber}" rows="4"
                          class="w-full border rounded px-2 py-1 text-sm focus:ring-2 focus:ring-teal-400 resize-y">${escapeHtml(lc.content || '')}</textarea>
                <div class="flex gap-2 mt-2">
                  <button data-lesson-number="${lessonNumber}" onclick="saveLessonContent(this.dataset.lessonNumber)"
                          class="px-3 py-1 bg-teal-600 text-white rounded text-xs hover:bg-teal-700">保存</button>
                  <button data-lesson-number="${lessonNumber}" data-content-local-action="cancel"
                          class="px-3 py-1 bg-gray-200 text-gray-700 rounded text-xs hover:bg-gray-300">キャンセル</button>
                </div>
              </div>
            </div>
            <div class="flex gap-1 flex-shrink-0">
              <button data-lesson-number="${lessonNumber}" data-content-local-action="edit"
                      class="p-1.5 text-gray-400 hover:text-teal-600" title="編集">
                <i class="fas fa-edit text-sm"></i>
              </button>
              <button data-lesson-number="${lessonNumber}" onclick="deleteLessonContent(this.dataset.lessonNumber)"
                      class="p-1.5 text-gray-400 hover:text-red-600" title="削除">
                <i class="fas fa-trash text-sm"></i>
              </button>
            </div>
          </div>
        </div>`;
      }).join('')}
    </div>`;
}

function editLessonContent(num) {
  document.getElementById(`lc-view-${num}`).classList.add('hidden');
  document.getElementById(`lc-edit-${num}`).classList.remove('hidden');
}

function cancelEditLessonContent(num) {
  document.getElementById(`lc-view-${num}`).classList.remove('hidden');
  document.getElementById(`lc-edit-${num}`).classList.add('hidden');
}

async function saveLessonContent(num) {
  const title   = document.getElementById(`lc-edit-title-${num}`)?.value;
  const content = document.getElementById(`lc-edit-content-${num}`)?.value;
  try {
    await axios.put(`/api/lesson-contents/${encodeURIComponent(num)}`, { title, content }, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    showNotification('保存しました', 'success');
    await loadLessonContents();
  } catch (err) {
    showNotification('保存に失敗しました', 'error');
  }
}

async function addLessonContent() {
  const num     = document.getElementById('lc-new-number')?.value?.trim();
  const title   = document.getElementById('lc-new-title')?.value;
  const content = document.getElementById('lc-new-content')?.value;
  if (!num) { showNotification('レッスン番号を入力してください', 'error'); return; }
  try {
    await axios.post('/api/lesson-contents', { lesson_number: num, title, content }, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    showNotification('追加しました', 'success');
    document.getElementById('lc-add-form').classList.add('hidden');
    document.getElementById('lc-new-number').value  = '';
    document.getElementById('lc-new-title').value   = '';
    document.getElementById('lc-new-content').value = '';
    await loadLessonContents();
  } catch (err) {
    showNotification('追加に失敗しました: ' + err.message, 'error');
  }
}

async function deleteLessonContent(num) {
  if (!confirm(`レッスン${num}の内容を削除しますか？`)) return;
  try {
    await axios.delete(`/api/lesson-contents/${encodeURIComponent(num)}`, {
      headers: { Authorization: `Bearer ${sessionToken}` }
    });
    showNotification('削除しました', 'success');
    await loadLessonContents();
  } catch (err) {
    showNotification('削除に失敗しました', 'error');
  }
}

function actionPointStyle(result) {
  return result.ratio == null ? { color: 'bg-gray-100 text-gray-600', label: '判定不可' } :
    result.rank === 'high' ? { color: 'bg-red-100 text-red-700', label: 'レッド' } :
    result.rank === 'middle' ? { color: 'bg-yellow-100 text-yellow-700', label: 'イエロー' } :
    { color: 'bg-green-100 text-green-700', label: 'グリーン' };
}
const studentActionPointDetails = new WeakMap();
function renderActionPointSummary(result, { expanded = false, modal = false } = {}) {
  const esc = value => escapeHtml(String(value ?? '')).replace(/"/g, '&quot;');
  const style = actionPointStyle(result);
  const percent = result.ratio == null ? '－' : `${(result.ratio * 100).toFixed(1)}%`;
  const rows = (result.items || []).map(item => {
    const status = item.status === 'evaluated' ? `${item.point}Pt` : item.status === 'exempt' ? '対象外' : '未取得・判定不能';
    const evidence = (item.evidence || []).map(incident => {
      const links = (incident.links || []).filter(link => /^https:\/\/discord\.com\/channels\/\d+\/\d+\/\d+$/.test(link))
        .map(link => `<a href="${esc(link)}" target="_blank" rel="noopener noreferrer" class="text-blue-600 underline">メッセージ</a>`).join(' / ');
      return `<p class="mt-1">${esc(incident.reason)} ${links}</p>`;
    }).join('');
    return `<div class="border-t py-2"><strong>${esc(item.label)}：${esc(status)}</strong><p>基準：${esc(item.criterion)}</p><p>${esc(item.reason)}</p>${evidence}</div>`;
  }).join('');
  return `<details ${expanded ? 'open' : ''} class="${modal ? 'text-sm leading-6' : 'text-xs'} text-left"><summary class="cursor-pointer rounded p-2 ${style.color}">${style.label} ${percent}（${esc(result.total)}Pt／評価済み${esc(result.evaluated)}項目） ▾</summary>
    <div class="bg-white text-gray-800 border rounded p-3 shadow ${modal ? 'w-full' : 'max-h-96 overflow-auto min-w-64'}"><p>各項目1Pt。60%以上レッド／30%以上イエロー／30%未満グリーン。未取得・対象外は分母から除外。</p><p>評価日時：${esc(result.evaluated_at)}</p>${rows}</div></details>`;
}

let studentActionPointDetailTrigger = null;
function closeStudentActionPointDetails() {
  document.getElementById('student-action-point-detail-modal')?.remove();
  if (document.getElementById('content')?.contains(studentActionPointDetailTrigger)) studentActionPointDetailTrigger.focus();
  studentActionPointDetailTrigger = null;
}
function openStudentActionPointDetails(button) {
  const root = document.getElementById('content');
  const cell = button.closest('.red-list-loading');
  const cached = cell && studentActionPointDetails.get(cell);
  if (!root?.contains(button) || currentPage !== 'students' || !sessionToken || !['admin', 'leader', 'crew'].includes(currentUser?.role) ||
    !cached || cached.token !== sessionToken || cached.actorId !== currentUser?.id || cached.role !== currentUser?.role || cached.studentId !== cell.dataset.studentId) return;
  const student = students.find(row => row.student_id === cached.studentId);
  if (!student) return;
  closeStudentActionPointDetails();
  studentActionPointDetailTrigger = button;
  const modal = document.createElement('div');
  modal.id = 'student-action-point-detail-modal';
  modal.className = 'fixed inset-0 z-50 bg-black bg-opacity-50 flex items-center justify-center p-4';
  modal.innerHTML = `<section role="dialog" aria-modal="true" aria-labelledby="student-action-point-detail-title" class="bg-white rounded-xl shadow-xl w-full max-w-xl max-h-[85vh] flex flex-col"><header class="flex items-center justify-between gap-3 p-4 border-b"><h3 id="student-action-point-detail-title" class="font-bold text-base">${escapeHtml(String(student.name || cached.studentId))}：アクションポイント</h3><button type="button" data-action-point-detail-close class="px-3 py-2 rounded bg-gray-100 text-sm flex-shrink-0">閉じる</button></header><div class="p-4 overflow-y-auto">${renderActionPointSummary(cached.result, { expanded: true, modal: true })}</div></section>`;
  root.appendChild(modal);
  modal.querySelector('[data-action-point-detail-close]').focus();
}

function getFilteredActionPointData(data) {
  const status = document.getElementById('action-point-status-filter')?.value || 'アクティブ';
  const plan = document.getElementById('action-point-plan-filter')?.value || 'non-lifetime';
  return data.filter(item => (status === 'all' || String(item.status || '').trim() === status) &&
    (plan === 'all' || (plan === 'non-lifetime' ? String(item.contract_plan || '').trim() !== '永久会員' : String(item.contract_plan || '').trim() === plan)));
}
function populateActionPointFilters() {
  const rows = [...currentRedListData, ...historyRedListData];
  const statusSelect = document.getElementById('action-point-status-filter');
  const planSelect = document.getElementById('action-point-plan-filter');
  const esc = value => escapeHtml(String(value)).replace(/"/g, '&quot;');
  const fill = (select, defaults, values, fallback) => {
    if (!select) return;
    const selected = select.value || fallback;
    const options = [...defaults, ...[...new Set(values.map(value => String(value || '').trim()).filter(Boolean))].sort().filter(value => !defaults.some(([key]) => key === value)).map(value => [value, value])];
    select.innerHTML = options.map(([key, label]) => `<option value="${esc(key)}">${esc(label)}</option>`).join('');
    select.value = options.some(([key]) => key === selected) ? selected : fallback;
  };
  fill(statusSelect, [['アクティブ', 'アクティブ'], ['all', 'すべて']], rows.map(row => row.status), 'アクティブ');
  fill(planSelect, [['non-lifetime', '永久会員以外'], ['all', 'すべて']], rows.map(row => row.contract_plan), 'non-lifetime');
}

let actionPointTrendGeneration = 0;
async function openStudentActionPointTrend(studentId) {
  const root = document.getElementById('content');
  const token = sessionToken;
  const actorId = currentUser?.id, actorRole = currentUser?.role;
  if (!root || !token || currentPage !== 'students' || !['admin', 'leader', 'crew'].includes(currentUser?.role)) return;
  const student = students.find(row => row.student_id === studentId);
  if (!student) return;
  document.getElementById('action-point-trend-modal')?.remove();
  const generation = ++actionPointTrendGeneration;
  const modal = document.createElement('div');
  modal.id = 'action-point-trend-modal';
  modal.className = 'fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center p-4';
  const esc = value => escapeHtml(String(value ?? '')).replace(/"/g, '&quot;');
  const frame = body => `<div class="bg-white rounded-xl p-5 w-full max-w-3xl max-h-screen overflow-auto"><div class="flex justify-between mb-4"><h3 class="text-lg font-bold">${esc(student.name)}：アクションポイントの推移</h3><button data-action-point-trend-close class="rounded px-3 py-1 bg-gray-100">閉じる</button></div>${body}</div>`;
  modal.innerHTML = frame('<p>履歴を取得中...</p>');
  root.appendChild(modal);
  const current = () => generation === actionPointTrendGeneration && sessionToken === token && currentUser?.id === actorId && currentUser?.role === actorRole && currentPage === 'students' &&
    document.getElementById('content') === root && root.contains(modal);
  try {
    const response = await axios.get(`${API_BASE}/api/red-list/student-history/${encodeURIComponent(studentId)}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!current()) return;
    if (!response.data.success) throw new Error('History unavailable');
    const rows = response.data.data;
    modal.innerHTML = frame(rows.length ? `<p class="text-xs text-gray-500 mb-3">月末固定記録を優先して表示します。固定前の月は最終評価記録です。評価済み項目数が異なるため、割合も併せて確認してください。</p><table class="w-full text-sm"><thead><tr><th class="text-left p-2">年月</th><th class="text-left p-2">評価・内訳</th><th class="text-left p-2">保存区分</th></tr></thead><tbody>${rows.map(row => `<tr class="border-t"><td class="p-2 align-top">${esc(row.year_month)}</td><td class="p-2">${renderActionPointSummary(row.action_points)}</td><td class="p-2 align-top">${row.source === 'snapshot' ? '月末固定' : '最終評価'}<br>${esc(row.saved_at || row.evaluated_at)}</td></tr>`).join('')}</tbody></table>` : '<p class="text-gray-500">アクションポイントの記録はまだありません。</p>');
  } catch {
    if (current()) modal.innerHTML = frame('<p class="text-red-600">履歴を取得できませんでした。閉じて再度お試しください。</p>');
  }
}
