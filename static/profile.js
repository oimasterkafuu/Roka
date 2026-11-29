/* 个人主页 /u/:username 逻辑（jQuery）。 */

var currentUsername = '';
var profileUsername = '';
var viewerGithubConfigured = false;
var githubActionBusy = false;
var githubCallbackMessage = '';
var passwordChangeBusy = false;

/* ---------- 基础工具 ---------- */

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function relativeTime(time) {
  var diff = Date.now() - time;
  if (diff < 0) {
    diff = 0;
  }
  var sec = Math.floor(diff / 1000);
  if (sec < 10) {
    return '刚刚';
  }
  if (sec < 60) {
    return sec + ' 秒前';
  }
  var min = Math.floor(sec / 60);
  if (min < 60) {
    return min + ' 分钟前';
  }
  var hour = Math.floor(min / 60);
  if (hour < 24) {
    return hour + ' 小时前';
  }
  var day = Math.floor(hour / 24);
  if (day < 30) {
    return day + ' 天前';
  }
  var d = new Date(time);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function fullTime(time) {
  var d = new Date(time);
  return (
    d.getFullYear() +
    '-' +
    pad2(d.getMonth() + 1) +
    '-' +
    pad2(d.getDate()) +
    ' ' +
    pad2(d.getHours()) +
    ':' +
    pad2(d.getMinutes())
  );
}

// 带 rating 颜色的用户名链接：统一走 /username.js 组件（全局缓存 + 批量补色）。
function userLink(username, colorClass, title, admin, banned) {
  return usernameLink(
    username,
    colorClass
      ? { colorClass: colorClass, title: title, admin: admin === true, banned: banned === true }
      : null,
  );
}

// 服务端渲染出的 @提及链接只带 data-username，这里批量补 rating 颜色。
function ensureUsernameColors($scope) {
  var names = [];
  $scope.find('[data-username]').each(function () {
    names.push($(this).attr('data-username'));
  });
  if (names.length) {
    usernameEnsureColors(names);
  }
}

async function apiPost(url, payload) {
  var res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  var data = null;
  try {
    data = await res.json();
  } catch (e) {
    // 忽略非 JSON 响应
  }
  if (!res.ok) {
    var err = new Error((data && data.error) || '请求失败，请稍后再试。');
    err.status = res.status;
    err.retryAfter = data && data.retryAfter;
    throw err;
  }
  return data;
}

/* ---------- GitHub 绑定与 Star ---------- */

function isOwnProfile() {
  return (
    !!currentUsername && !!profileUsername && currentUsername.toLowerCase() === profileUsername.toLowerCase()
  );
}

function normalizeGithubProfile(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  var login = value.login;
  if (
    typeof login !== 'string' ||
    login.length > 39 ||
    !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login) ||
    login.indexOf('--') !== -1 ||
    typeof value.htmlUrl !== 'string'
  ) {
    return null;
  }
  try {
    var url = new URL(value.htmlUrl);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'github.com' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash ||
      url.pathname !== '/' + encodeURIComponent(login)
    ) {
      return null;
    }
    return {
      login: login,
      htmlUrl: url.toString(),
      starred: value.starred === true,
      starState: ['starred', 'not-starred', 'unknown', 'stale'].includes(value.starState)
        ? value.starState
        : 'unknown',
      starVerifiedAt: Number.isFinite(value.starVerifiedAt) ? value.starVerifiedAt : null,
    };
  } catch (e) {
    return null;
  }
}

function syncProfileStar(github) {
  var previous = usernameColorCache[profileUsername] || {};
  previous.starred = !!(github && github.starred);
  previous.starState = github ? github.starState : 'unknown';
  var seed = {};
  seed[profileUsername] = previous;
  usernameCacheSeed(seed);
}

function setGithubActionStatus(message) {
  $('#github-action-status').text(message || '');
}

function setGithubActionBusy(busy) {
  githubActionBusy = busy;
  $('#github-bind-btn').prop('disabled', busy || !viewerGithubConfigured);
  $('#github-unlink-btn').prop('disabled', busy);
}

function renderGithubProfile(value) {
  var github = normalizeGithubProfile(value);
  var own = isOwnProfile();
  syncProfileStar(github);
  $('#p-github-link').hide().attr('href', '#').text('');
  if (github) {
    $('#p-github-link')
      .attr('href', github.htmlUrl)
      .text('GitHub：' + github.login)
      .show();
  }

  $('#github-link-card').toggle(own);
  if (!own) {
    return;
  }

  $('#github-not-configured').toggle(!viewerGithubConfigured);
  $('#github-linked-view').toggle(!!github);
  $('#github-unlinked-view').toggle(!github);
  $('#github-repo-link').toggle(!!github);
  $('#github-bind-btn')
    .text(github ? '换绑 GitHub' : '绑定 GitHub')
    .prop('disabled', githubActionBusy || !viewerGithubConfigured);
  $('#github-unlink-btn').toggle(!!github).prop('disabled', githubActionBusy);

  if (!github) {
    $('#github-account-link').hide().attr('href', '#').text('');
    $('#github-star-state, #github-star-verified').text('');
    return;
  }

  var starText = {
    starred: '已确认你 Star 了 Roka，用户名的前半名已变为金色。',
    'not-starred': 'Star Roka 后，用户名的前半名会变为金色。',
    unknown: '暂无已保存的 Star 状态。',
    stale: 'Star 核验时间较早，已保存的用户名外观保持不变。',
  };
  $('#github-account-link')
    .attr('href', github.htmlUrl)
    .text('已绑定 GitHub：' + github.login)
    .show();
  $('#github-star-state').text(starText[github.starState]);
  $('#github-star-verified').text(
    github.starVerifiedAt ? '最近核验：' + fullTime(github.starVerifiedAt) : '',
  );
}

function consumeGithubCallbackMessage() {
  var params = new URLSearchParams(location.search);
  var code = params.get('github');
  if (code === null) {
    return '';
  }
  var messages = {
    linked: 'GitHub 账号绑定成功。',
    'not-configured': '管理员尚未配置 GitHub OAuth，暂不能绑定。',
    state: 'GitHub 绑定状态已失效，请重新发起绑定。',
    denied: '你已取消 GitHub 授权，账号绑定未变更。',
    exchange: 'GitHub 授权交换失败，请稍后重试。',
    identity: '无法确认 GitHub 账号身份，请稍后重试。',
    conflict: '该 GitHub 账号已绑定其他 Roka 账号，请先解绑或更换账号。',
    failed: 'GitHub 绑定失败，请稍后重试。',
  };
  params.delete('github');
  var search = params.toString();
  history.replaceState(null, '', location.pathname + (search ? '?' + search : '') + location.hash);
  return messages[code] || '';
}

$('#github-bind-btn').on('click', async function () {
  if (githubActionBusy || !viewerGithubConfigured) {
    return;
  }
  setGithubActionBusy(true);
  setGithubActionStatus('正在跳转到 GitHub 授权…');
  try {
    var data = await apiPost('/api/auth/github/start', {});
    if (!data || typeof data.url !== 'string' || !data.url) {
      throw new Error('GitHub 授权地址无效，请稍后重试。');
    }
    location.assign(data.url);
  } catch (err) {
    setGithubActionBusy(false);
    setGithubActionStatus(err.message);
  }
});

$('#github-unlink-btn').on('click', async function () {
  if (githubActionBusy || !confirm('确定解绑 GitHub 账号吗？')) {
    return;
  }
  setGithubActionBusy(true);
  setGithubActionStatus('');
  try {
    await apiPost('/api/auth/github/unlink', {});
    renderGithubProfile(null);
    setGithubActionStatus('GitHub 账号已解绑。');
  } catch (err) {
    setGithubActionStatus(err.message);
  } finally {
    setGithubActionBusy(false);
  }
});

function setPasswordChangeStatus(message) {
  $('#password-change-status').text(message || '');
}

function setPasswordChangeBusy(busy) {
  passwordChangeBusy = busy;
  $('#password-change-btn').prop('disabled', busy);
}

function renderPasswordChange() {
  var own = isOwnProfile();
  $('#password-change-card').toggle(own);
  if (!own) {
    setPasswordChangeBusy(false);
    setPasswordChangeStatus('');
  }
}

$('#password-change-form input').on('invalid', function (event) {
  event.preventDefault();
  if (this.id === 'new-password' || this.id === 'confirm-password') {
    setPasswordChangeStatus('密码长度必须在 6 到 72 位之间。');
  } else {
    setPasswordChangeStatus('当前密码错误。');
  }
});

$('#password-change-form').on('submit', async function (event) {
  event.preventDefault();
  if (passwordChangeBusy || !isOwnProfile()) {
    return;
  }

  var currentPassword = $('#current-password').val();
  var newPassword = $('#new-password').val();
  var confirmPassword = $('#confirm-password').val();
  if (newPassword.length < 6 || newPassword.length > 72) {
    setPasswordChangeStatus('密码长度必须在 6 到 72 位之间。');
    return;
  }
  if (newPassword !== confirmPassword) {
    setPasswordChangeStatus('两次输入的新密码不一致。');
    return;
  }
  if (newPassword === currentPassword) {
    setPasswordChangeStatus('新密码不能与当前密码相同。');
    return;
  }

  setPasswordChangeBusy(true);
  setPasswordChangeStatus('正在修改密码…');
  try {
    await apiPost('/api/auth/change-password', {
      currentPassword: currentPassword,
      newPassword: newPassword,
      confirmPassword: confirmPassword,
    });
    $('#current-password, #new-password, #confirm-password').val('');
    setPasswordChangeStatus('密码修改成功。');
  } catch (err) {
    setPasswordChangeStatus(err.status ? err.message : '网络请求失败，请稍后重试。');
  } finally {
    setPasswordChangeBusy(false);
  }
});

/* ---------- 顶部 chrome ---------- */

async function loadViewer() {
  viewerGithubConfigured = false;
  try {
    var res = await fetch('/api/auth/me');
    if (!res.ok) {
      currentUsername = '';
      $('#account-name').hide();
      $('#login-btn').show();
      return false;
    }
    var data = await res.json();
    currentUsername = data.username;
    viewerGithubConfigured = !!(data.github && data.github.configured === true);
    $('#account-name').replaceWith(usernameLink(currentUsername));
    usernameEnsureColors([currentUsername]);
    return true;
  } catch (e) {
    currentUsername = '';
    $('#account-name').hide();
    $('#login-btn').show();
    return false;
  }
}

$('#back-home-btn').on('click', function () {
  location.href = '/';
});

/* ---------- 用户信息 ---------- */

async function loadProfile() {
  var res = await fetch('/api/profile/' + encodeURIComponent(profileUsername));
  if (res.status === 404) {
    $('#profile-not-found').show();
    return false;
  }
  if (!res.ok) {
    $('#profile-not-found .panel-empty').text('加载失败，请稍后再试。');
    $('#profile-not-found').show();
    return false;
  }
  var p = await res.json();
  profileUsername = p.username;
  document.title = 'Roka - ' + p.username;
  var seed = {};
  seed[p.username] = p;
  usernameCacheSeed(seed);
  $('#p-name').attr('data-username', p.username).text(p.username);
  usernameRefreshRendered();
  $('#p-title').text(p.banned ? '' : p.title || '');
  $('#p-max-rating').text(Math.round(getMaxRating(p.ratingHistory || [], p.rating)));
  setRatingWithProvisional($('#p-rating'), p.rating, p.provisional);
  $('#p-rating-confidence')
    .text(`评级偏差 RD ${p.ratingDeviation.toFixed(1)}${p.provisional ? ' · 成绩暂定' : ''}`)
    .attr('title', `波动率 σ ${p.ratingVolatility.toFixed(6)}`);
  $('#p-days').text(p.registeredDays);
  $('#p-points').text(Number.isFinite(p.points) ? p.points : 0);
  $('#p-level').text(p.ratingGames);
  $('#p-level-label').text(p.level && p.level.level ? p.level.level : 1);
  $('#p-rating-rank').text(p.ratingRawRank > 0 ? p.ratingDisplayRank || '-' : '-');
  var level = p.level || { points: 0, currentLevelPoints: 0, nextLevelPoints: 16, progress: 0 };
  $('#p-level-progress').css('width', Math.round((level.progress || 0) * 100) + '%');
  $('#p-level-next').text(
    level.nextLevelPoints === null
      ? '已达到最高等级'
      : level.points +
          ' / ' +
          level.nextLevelPoints +
          '，距下一级还差 ' +
          (level.nextLevelPoints - level.points),
  );
  $('#profile-main').show();
  renderGithubProfile(p.github);
  renderPasswordChange();
  if (githubCallbackMessage) {
    if (isOwnProfile()) {
      setGithubActionStatus(githubCallbackMessage);
    }
    githubCallbackMessage = '';
  }
  renderAmbassador(p);
  renderRatingChanges(p.ratingHistory || []);
  renderRatingChart(p.ratingHistory || []);
  return true;
}

function renderAmbassador(profile) {
  var ambassador = profile.ambassador || { activatedCount: 0, badgeLevel: 0 };
  var count = Number.isFinite(ambassador.activatedCount) ? ambassador.activatedCount : 0;
  var level = Number.isFinite(ambassador.badgeLevel) ? ambassador.badgeLevel : 0;
  $('#ambassador-badge')
    .toggle(level > 0)
    .text(level > 0 ? '推广大使 · Lv ' + level : '');
  $('#ambassador-summary').text(
    count > 0 ? '已感谢 ' + count + ' 位新玩家完成首次有效对局。' : '还没有有效邀请。',
  );
  var ownProfile =
    currentUsername && currentUsername.toLowerCase() === String(profile.username).toLowerCase();
  $('#referral-share').toggle(Boolean(ownProfile));
  if (ownProfile) {
    $('#referral-link').val(location.origin + '/invite/' + encodeURIComponent(profile.username));
  }
}

$('#referral-copy').on('click', async function () {
  var input = $('#referral-link')[0];
  if (!input || !input.value) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(input.value);
    } else {
      input.select();
      document.execCommand('copy');
    }
    $(this).text('已复制');
    var $button = $(this);
    setTimeout(function () {
      $button.text('复制');
    }, 1500);
  } catch (e) {
    input.focus();
    input.select();
    $(this).text('请手动复制');
  }
});

function setRatingWithProvisional($el, rating, provisional) {
  $el.empty().text(Math.round(rating));
  if (provisional === true) {
    $('<span class="rating-provisional">?</span>').attr('title', '评级偏差较高，成绩暂定').appendTo($el);
  }
}

// 最高 Rating：历史记录与当前显示分取最大值；无历史时即当前分。
function getMaxRating(history, currentRating) {
  var max = Number.isFinite(currentRating) ? currentRating : 0;
  (Array.isArray(history) ? history : []).forEach(function (point) {
    if (Number.isFinite(point.r) && point.r > max) {
      max = point.r;
    }
  });
  return max;
}

// 最近 6 局 Rating 变更：相邻历史点差值，带符号着色与相对时间。
function renderRatingChanges(history) {
  var $box = $('#rating-changes');
  var $list = $('#rating-changes-list');
  $list.empty();
  var points = (Array.isArray(history) ? history : []).filter(function (p) {
    return Number.isFinite(p.t) && Number.isFinite(p.r);
  });
  if (points.length < 2) {
    $box.hide();
    return;
  }
  // 取末尾 7 个点以算最近 6 条 delta；最旧一条没有前驱，不展示。
  var recent = points.slice(-7);
  var items = [];
  for (var i = 1; i < recent.length; i++) {
    items.push({
      t: recent[i].t,
      r: recent[i].r,
      delta: recent[i].r - recent[i - 1].r,
    });
  }
  // 新的在前。
  items.reverse();
  items.forEach(function (item) {
    var delta = Math.round(item.delta);
    var cls = delta > 0 ? 'delta-pos' : delta < 0 ? 'delta-neg' : 'delta-zero';
    var text = (delta > 0 ? '+' : '') + delta;
    var $li = $('<li class="rating-change-item"></li>');
    $('<span class="rating-change-delta"></span>').addClass(cls).text(text).appendTo($li);
    $('<span class="rating-change-value"></span>').text(Math.round(item.r)).appendTo($li);
    $('<span class="rating-change-time"></span>')
      .text(relativeTime(item.t))
      .attr('title', fullTime(item.t))
      .appendTo($li);
    $list.append($li);
  });
  $box.show();
}

/* ---------- Rating 历史折线图（纯 SVG） ---------- */

function renderRatingChart(history) {
  var $box = $('#rating-chart');
  $box.empty();
  if (!Array.isArray(history) || history.length === 0) {
    $('#rating-chart-empty').show();
    return;
  }
  $('#rating-chart-empty').hide();

  var W = 720;
  var H = 260;
  var padL = 48;
  var padR = 16;
  var padT = 16;
  var padB = 14;
  var plotW = W - padL - padR;
  var plotH = H - padT - padB;

  var points = history
    .filter(function (p) {
      return Number.isFinite(p.t) && Number.isFinite(p.r);
    })
    .sort(function (a, b) {
      return a.t - b.t;
    });
  if (points.length === 0) {
    $('#rating-chart-empty').show();
    return;
  }

  var tMin = points[0].t;
  var tMax = points[points.length - 1].t;
  var rMin = Math.min.apply(
    null,
    points.map(function (p) {
      return p.r;
    }),
  );
  var rMax = Math.max.apply(
    null,
    points.map(function (p) {
      return p.r;
    }),
  );
  // 历史最高 rating，用于突出显示峰值数据点。
  var peakR = rMax;
  if (tMax === tMin) {
    tMax = tMin + 1;
  }
  if (rMax === rMin) {
    rMin -= 10;
    rMax += 10;
  }
  // 纵轴留一点边距。
  var rPad = (rMax - rMin) * 0.08;
  rMin -= rPad;
  rMax += rPad;

  function x(t) {
    return padL + ((t - tMin) / (tMax - tMin)) * plotW;
  }
  function y(r) {
    return padT + (1 - (r - rMin) / (rMax - rMin)) * plotH;
  }

  var ns = 'http://www.w3.org/2000/svg';
  var svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
  svg.setAttribute('class', 'rating-chart-svg');

  function el(name, attrs, text) {
    var node = document.createElementNS(ns, name);
    for (var k in attrs) {
      node.setAttribute(k, attrs[k]);
    }
    if (text !== undefined) {
      node.textContent = text;
    }
    svg.appendChild(node);
    return node;
  }

  // 横向网格 + 纵轴刻度（4 档）
  var i;
  for (i = 0; i <= 4; i++) {
    var r = rMin + ((rMax - rMin) * i) / 4;
    var yy = y(r);
    el('line', {
      x1: padL,
      y1: yy,
      x2: W - padR,
      y2: yy,
      stroke: '#eef1f6',
      'stroke-width': 1,
    });
    el(
      'text',
      {
        x: padL - 8,
        y: yy + 4,
        'text-anchor': 'end',
        'font-size': 11,
        fill: '#9aa4b2',
      },
      String(Math.round(r)),
    );
  }

  // 横轴为时间轴，但不绘制日期刻度文字（过于密集），只保留折线本身。

  // 坐标轴线
  el('line', { x1: padL, y1: padT, x2: padL, y2: H - padB, stroke: '#d5dce6', 'stroke-width': 1 });
  el('line', {
    x1: padL,
    y1: H - padB,
    x2: W - padR,
    y2: H - padB,
    stroke: '#d5dce6',
    'stroke-width': 1,
  });

  // 折线
  var path = points
    .map(function (p, idx2) {
      return (idx2 === 0 ? 'M' : 'L') + x(p.t).toFixed(2) + ' ' + y(p.r).toFixed(2);
    })
    .join(' ');
  el('path', {
    d: path,
    fill: 'none',
    stroke: 'teal',
    'stroke-width': 2,
    'stroke-linejoin': 'round',
    'stroke-linecap': 'round',
  });

  // 数据点；历史最高点用更大半径 + 金色突出显示，tooltip 不变。
  points.forEach(function (p) {
    var isPeak = p.r === peakR;
    var c = el('circle', {
      cx: x(p.t),
      cy: y(p.r),
      r: isPeak ? 5 : 3,
      fill: isPeak ? '#ffd54a' : '#ffffff',
      stroke: isPeak ? '#d4a017' : 'teal',
      'stroke-width': isPeak ? 2 : 1.5,
    });
    var title = document.createElementNS(ns, 'title');
    title.textContent = Math.round(p.r) + ' · ' + fullTime(p.t) + (p.migration ? ' · 评级迁移锚点' : '');
    c.appendChild(title);
  });

  $box.append(svg);
}

/* ---------- 动态（复用首页渲染逻辑） ---------- */

var FEED_LIMIT = 10;
var feedPage = 1;
var feedPages = 1;
var feedLoading = false;

function commentButtonText(count) {
  return count > 0 ? '评论 ' + count : '评论';
}

function createCommentElement(comment) {
  var $item = $('<div class="comment-item"></div>').attr('data-id', comment.id);
  // 评论作者：统一用户名组件（服务端已附 authorInfo：colorClass/title）。
  var $author = usernameLink(comment.author, comment.authorInfo || null, 'comment-author');
  $item.append($author);
  // html 字段由服务端渲染并消毒；响应没有 html 字段时退化为纯文本。
  var $text = $('<span class="comment-text"></span>');
  if (comment.html) {
    $text.html(comment.html);
  } else {
    $text.text(comment.text).css('white-space', 'pre-wrap');
  }
  $item.append($text);
  ensureUsernameColors($text);
  $('<span class="comment-time"></span>')
    .text(relativeTime(comment.time))
    .attr('title', fullTime(comment.time))
    .appendTo($item);
  // 删除入口：与动态删除同风格，作者本人或管理员可见（服务端 canManage 判定）。
  if (comment.canManage) {
    $('<button type="button" class="comment-delete-btn"></button>').text('删除').appendTo($item);
  }
  return $item;
}

function createPostElement(post) {
  var $item = $('<div class="feed-item"></div>').attr('data-id', post.id);
  // 原始 text 缓存在元素上，供内联编辑回填。
  $item.data('raw-text', post.text);

  var $head = $('<div class="feed-item-head"></div>');
  var $author = usernameLink(post.author, post.authorInfo || null, 'feed-author');
  $author.appendTo($head);
  $('<span class="feed-time"></span>')
    .text(relativeTime(post.time))
    .attr('title', fullTime(post.time))
    .appendTo($head);
  $head.appendTo($item);

  var $wrap = $('<div class="feed-body-wrap"></div>');
  // html 字段由服务端渲染并消毒，可直接注入。
  var $text = $('<div class="feed-text"></div>').html(post.html).appendTo($wrap);
  ensureUsernameColors($text);
  $wrap.appendTo($item);

  var $actions = $('<div class="feed-actions"></div>');
  if (currentUsername) {
    var $likeBtn = $('<button type="button" class="like-btn"></button>');
    $likeBtn.toggleClass('liked', post.likes.indexOf(currentUsername) !== -1);
    $('<span class="heart"></span>')
      // 自定义 SVG 爱心，避免 ♥ 字符在不同设备上渲染不一致（有的平台会变成 emoji）。
      .html(
        '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/></svg>',
      )
      .appendTo($likeBtn);
    $('<span class="like-count"></span>').text(post.likes.length).appendTo($likeBtn);
    $likeBtn.appendTo($actions);
  }
  $('<button type="button" class="comment-toggle"></button>')
    .text(commentButtonText(post.comments.length))
    .appendTo($actions);
  if (post.canManage) {
    $('<button type="button" class="feed-edit-btn"></button>').text('编辑').appendTo($actions);
    $('<button type="button" class="feed-delete-btn"></button>').text('删除').appendTo($actions);
  }
  $actions.appendTo($item);

  var $comments = $('<div class="comment-section"></div>').hide();
  var $commentList = $('<div class="comment-list"></div>');
  post.comments.forEach(function (comment) {
    $commentList.append(createCommentElement(comment));
  });
  $commentList.appendTo($comments);
  if (currentUsername) {
    var $inputRow = $('<div class="comment-input-row"></div>');
    $(
      '<input type="text" class="comment-input" maxlength="200" data-mention placeholder="写下你的评论…" />',
    ).appendTo($inputRow);
    $('<button type="button" class="btn btn-primary btn-sm comment-send">回复</button>').appendTo($inputRow);
    $inputRow.appendTo($comments);
  }
  $comments.appendTo($item);

  return $item;
}

// 长说说折叠：渲染后高度超过 220px 的加渐变遮罩并显示「展开」按钮。
function applyCollapse($item) {
  var $wrap = $item.find('.feed-body-wrap');
  var textEl = $wrap.find('.feed-text')[0];
  if (!textEl || textEl.scrollHeight <= 220) {
    return;
  }
  $wrap.addClass('collapsed');
  var $btn = $('<button type="button" class="feed-expand-btn">展开</button>');
  $btn.on('click', function () {
    var collapsed = $wrap.toggleClass('collapsed').hasClass('collapsed');
    $btn.text(collapsed ? '展开' : '收起');
  });
  $wrap.after($btn);
}

function renderFeedPage(data) {
  var $list = $('#feed-list');
  $list.empty();
  var items = Array.isArray(data.items) ? data.items : [];
  items.forEach(function (post) {
    var $item = createPostElement(post);
    $list.append($item);
    applyCollapse($item);
  });
  $('#feed-empty').toggle(items.length === 0);
  feedPage = data.page;
  feedPages = data.pages;
  renderFeedPager();
}

function renderFeedPager() {
  var $pager = $('#feed-pager');
  $pager.empty();
  if (feedPages <= 1 && feedPage <= 1) {
    $pager.hide();
    return;
  }
  $pager.show();
  var $prev = $('<button type="button">上一页</button>')
    .prop('disabled', feedPage <= 1)
    .on('click', function () {
      loadFeeds(feedPage - 1);
    });
  $pager.append($prev);

  var pages = [];
  var i;
  for (i = 1; i <= feedPages; i++) {
    if (i === 1 || i === feedPages || Math.abs(i - feedPage) <= 2) {
      pages.push(i);
    }
  }
  var last = 0;
  pages.forEach(function (p) {
    if (last && p - last > 1) {
      $pager.append($('<span class="pager-ellipsis">…</span>'));
    }
    var $btn = $('<button type="button"></button>')
      .text(p)
      .toggleClass('current', p === feedPage);
    if (p !== feedPage) {
      $btn.on('click', function () {
        loadFeeds(p);
      });
    }
    $pager.append($btn);
    last = p;
  });

  var $next = $('<button type="button">下一页</button>')
    .prop('disabled', feedPage >= feedPages)
    .on('click', function () {
      loadFeeds(feedPage + 1);
    });
  $pager.append($next);
}

async function loadFeeds(page) {
  if (feedLoading) {
    return;
  }
  feedLoading = true;
  try {
    var res = await fetch(
      '/api/profile/' + encodeURIComponent(profileUsername) + '/feeds?page=' + page + '&limit=' + FEED_LIMIT,
    );
    if (!res.ok) {
      throw new Error('动态加载失败，请稍后再试。');
    }
    var data = await res.json();
    renderFeedPage(data);
  } catch (err) {
    alert(err.message);
  } finally {
    feedLoading = false;
  }
}

$('#feed-list')
  .on('click', '.like-btn', async function () {
    var $btn = $(this);
    if ($btn.data('busy')) {
      return;
    }
    $btn.data('busy', true);
    try {
      var data = await apiPost('/api/feeds/like', {
        id: $btn.closest('.feed-item').attr('data-id'),
      });
      $btn.toggleClass('liked', data.liked);
      $btn.find('.like-count').text(data.likes);
    } catch (err) {
      alert(err.message);
    } finally {
      $btn.data('busy', false);
    }
  })
  .on('click', '.comment-toggle', function () {
    $(this).closest('.feed-item').find('.comment-section').toggle();
  })
  .on('click', '.comment-send', function () {
    sendComment($(this).closest('.feed-item'));
  })
  .on('keypress', '.comment-input', function (e) {
    // 提及补全下拉打开时回车用于选中候选，不提交评论。
    if (
      e.keyCode == 13 &&
      !(window.mentionAutocompleteShouldIgnoreEnter && window.mentionAutocompleteShouldIgnoreEnter(this))
    ) {
      sendComment($(this).closest('.feed-item'));
    }
  })
  .on('click', '.feed-edit-btn', function () {
    startEdit($(this).closest('.feed-item'));
  })
  .on('click', '.feed-delete-btn', async function () {
    var $item = $(this).closest('.feed-item');
    if (!confirm('确定删除这条动态吗？')) {
      return;
    }
    try {
      await apiPost('/api/feeds/delete', { id: $item.attr('data-id') });
      if ($('#feed-list .feed-item').length <= 1 && feedPage > 1) {
        loadFeeds(feedPage - 1);
      } else {
        loadFeeds(feedPage);
      }
    } catch (err) {
      alert(err.message);
    }
  })
  .on('click', '.comment-delete-btn', async function () {
    var $comment = $(this).closest('.comment-item');
    var $item = $comment.closest('.feed-item');
    if (!confirm('确定删除这条评论吗？')) {
      return;
    }
    try {
      await apiPost('/api/feeds/comment/delete', {
        id: $item.attr('data-id'),
        commentId: $comment.attr('data-id'),
      });
      $comment.remove();
      var count = $item.find('.comment-item').length;
      $item.find('.comment-toggle').text(commentButtonText(count));
    } catch (err) {
      alert(err.message);
    }
  });

async function sendComment($item) {
  var $input = $item.find('.comment-input');
  var text = $input.val().trim();
  if (!text) {
    return;
  }
  try {
    var data = await apiPost('/api/feeds/comment', {
      id: $item.attr('data-id'),
      text: text,
    });
    $item.find('.comment-list').append(createCommentElement(data.comment));
    $input.val('');
    var count = $item.find('.comment-item').length;
    $item.find('.comment-toggle').text(commentButtonText(count));
  } catch (err) {
    alert(err.message);
  }
}

function startEdit($item) {
  if ($item.find('.feed-edit').length > 0) {
    return;
  }
  var id = $item.attr('data-id');
  var original = $item.data('raw-text') || '';
  var $edit = $('<div class="feed-edit"></div>');
  var $textarea = $('<textarea maxlength="300"></textarea>').val(original).appendTo($edit);
  var $actions = $('<div class="feed-edit-actions"></div>');
  $('<button type="button" class="btn btn-primary btn-sm">保存</button>')
    .on('click', async function () {
      var text = $textarea.val().trim();
      if (!text) {
        alert('内容不能为空。');
        return;
      }
      try {
        await apiPost('/api/feeds/edit', { id: id, text: text });
        loadFeeds(feedPage);
      } catch (err) {
        alert(err.message);
      }
    })
    .appendTo($actions);
  $('<button type="button" class="btn btn-ghost btn-sm">取消</button>')
    .on('click', function () {
      $edit.remove();
      $item.find('.feed-body-wrap, .feed-expand-btn, .feed-actions').show();
    })
    .appendTo($actions);
  $edit.append($actions);
  $item.find('.feed-body-wrap, .feed-expand-btn, .feed-actions').hide();
  $item.find('.comment-section').before($edit);
  $textarea.trigger('focus');
}

/* ---------- 他的回放 ---------- */

var REPLAYS_LIMIT = 10;
var replaysOffset = 0;

async function loadReplays(offset) {
  try {
    var res = await fetch(
      '/api/profile/' +
        encodeURIComponent(profileUsername) +
        '/replays?offset=' +
        offset +
        '&limit=' +
        REPLAYS_LIMIT,
    );
    if (!res.ok) {
      return;
    }
    var data = await res.json();
    var items = Array.isArray(data.items) ? data.items : [];
    replaysOffset = offset;
    var $body = $('#replays-body');
    $body.empty();
    $('#replays-empty').toggle(items.length === 0);
    items.forEach(function (item) {
      var $tr = $('<tr></tr>').on('click', function () {
        location.href = '/replays/' + encodeURIComponent(item.id);
      });
      $('<td></td>')
        .text(relativeTime(item.time * 1000))
        .attr('title', fullTime(item.time * 1000))
        .appendTo($tr);
      $('<td></td>').text(item.turn).appendTo($tr);
      // 名次列：有队伍分组（组队局归档写入 teams）时同队合并成一组——
      // 组内 ', '、组间 ' › '、组序为终局队伍名次序；旧数据无 teams 时回退 rank 平铺
      // （与首页回放列表同一口径）。成员名统一走 username.js 组件，阻止冒泡避免整行跳转。
      var $rankTd = $('<td></td>').appendTo($tr);
      var linkOpts = { stopPropagation: true };
      var rankNames = Array.isArray(item.rank) ? item.rank : [];
      usernameEnsureColors(rankNames);
      if (Array.isArray(item.teams) && item.teams.length) {
        item.teams.forEach(function (team, index) {
          if (index > 0) $rankTd.append(' › ');
          (team.members || []).forEach(function (member, mi) {
            if (mi > 0) $rankTd.append(', ');
            usernameLink(member, null, null, linkOpts).appendTo($rankTd);
          });
        });
      } else {
        rankNames.forEach(function (member, mi) {
          if (mi > 0) $rankTd.append(' › ');
          usernameLink(member, null, null, linkOpts).appendTo($rankTd);
        });
      }
      $body.append($tr);
    });
    $('#replays-prev').prop('disabled', offset <= 0);
    $('#replays-next').prop('disabled', !data.has_more);
  } catch (e) {
    // 忽略加载失败
  }
}

$('#replays-prev').on('click', function () {
  loadReplays(Math.max(0, replaysOffset - REPLAYS_LIMIT));
});
$('#replays-next').on('click', function () {
  loadReplays(replaysOffset + REPLAYS_LIMIT);
});

/* ---------- 启动 ---------- */

// 用户名从 /u/:username 路径解析。
var match = location.pathname.match(/^\/u\/([^/]+)\/?$/);
if (match) {
  profileUsername = decodeURIComponent(match[1]);
}

githubCallbackMessage = consumeGithubCallbackMessage();

if (!profileUsername) {
  $('#profile-not-found').show();
} else {
  loadViewer().then(function () {
    loadProfile().then(function (ok) {
      if (!ok) {
        return;
      }
      loadFeeds(1);
      loadReplays(0);
    });
  });
}

// rating 或身份外观变更后，重拉名字颜色及主页头衔。
// query.home 标记为监听连接，服务端不会用它参与同账号连接互斥。
var profileSocket = io({ query: { home: '1' } });
profileSocket.on('force_logout', function (payload) {
  if (!payload || payload.reason !== 'password-changed') return;
  profileSocket.disconnect();
  location.reload();
});
profileSocket.on('home_leaderboard', function () {
  usernameColorsInvalidate();
  loadProfile();
});
