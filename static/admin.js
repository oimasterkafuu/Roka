/* 后台管理页 /admin 逻辑（jQuery）。 */

var currentUsername = '';
var viewerIsSuperAdmin = false;
var usersCache = [];
var USER_PAGE_SIZE = 20;
var userSearchQuery = '';
var userPage = 1;
var currentAdminTab = 'dashboard';
var securityEventsCache = [];
var securityBefore = null;
var securityRequest = 0;
var reviewRequest = 0;
var chatLoaded = false;
var usersLoaded = false;
var botsLoaded = false;
var ADMIN_TABS = ['dashboard', 'users', 'security', 'account-associations', 'chat', 'bots'];
var ASSOCIATION_API = '/api/admin/account-associations';
var ASSOCIATION_EVIDENCE_LABELS = {
  browser: '持久浏览器令牌',
  render: '渲染摘要',
  environment: '浏览器环境摘要',
  session: '临时会话令牌',
};
var ASSOCIATION_CONFIDENCE = { high: '高', 'medium-high': '较高', medium: '中', low: '低' };
var associationPage = 1;
var associationRequest = 0;
var SECURITY_EVENT_LABELS = {
  username_rejected: '违规用户名拦截',
  username_auto_banned: '用户名自动封禁',
  username_manual_review: '用户名待复核',
  possible_ban_evasion: '可能绕封关联',
  registration_rate_limited: '批量注册拦截',
  content_manual_review: '动态/评论待复核',
  chat_manual_review: '公开聊天待复核',
  content_scan_completed: '内容核查结果',
  username_scan_completed: '全量扫描完成',
};

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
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

function relativeTime(time) {
  var diff = Math.max(0, Date.now() - time);
  var sec = Math.floor(diff / 1000);
  if (sec < 60) return '刚刚';
  var min = Math.floor(sec / 60);
  if (min < 60) return min + ' 分钟前';
  var hour = Math.floor(min / 60);
  if (hour < 24) return hour + ' 小时前';
  var day = Math.floor(hour / 24);
  if (day < 30) return day + ' 天前';
  return fullTime(time);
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
    throw err;
  }
  return data;
}

function securityEventLabel(type) {
  return SECURITY_EVENT_LABELS[type] || type;
}

function scanResultText(result) {
  if (!result) return '最近一次全量扫描：尚未执行';
  return (
    '最近完成 ' +
    fullTime(result.completedAt) +
    '；扫描 ' +
    result.scanned +
    '，命中 ' +
    result.hits +
    '，自动封禁 ' +
    result.autoBanned +
    '，跳过 ' +
    result.skipped
  );
}

/* ---------- 标签页 ---------- */

function tabPanel(name) {
  return $('#' + (name === 'chat' ? 'chat-audit' : name === 'bots' ? 'bots-card' : 'panel-' + name));
}

function showAdminTab(name, loadData) {
  if (ADMIN_TABS.indexOf(name) === -1 || (name === 'bots' && !viewerIsSuperAdmin)) name = 'dashboard';
  currentAdminTab = name;
  ADMIN_TABS.forEach(function (tab) {
    var selected = tab === name;
    $('#tab-' + tab)
      .attr('aria-selected', selected ? 'true' : 'false')
      .attr('tabindex', selected ? 0 : -1);
    var $panel = tabPanel(tab);
    if (tab === 'bots') {
      $panel.toggle(viewerIsSuperAdmin && selected);
    } else {
      $panel.prop('hidden', !selected);
    }
  });
  if (!loadData) return;
  if (name === 'dashboard') loadDashboard();
  if (name === 'users') loadUsers();
  if (name === 'security') refreshSecurity();
  if (name === 'account-associations' && currentUsername) loadAccountAssociations(1);
  if (name === 'chat' && !chatLoaded) loadChatAudit(false);
  if (name === 'bots' && viewerIsSuperAdmin) {
    if (!botsLoaded) {
      loadBotTemplates();
      loadBots();
    }
  }
}

function navigateAdminTab(name) {
  if (location.hash === '#' + name) showAdminTab(name, true);
  else location.hash = name;
}

$('.admin-tab').on('click', function (event) {
  event.preventDefault();
  navigateAdminTab($(this).attr('href').slice(1));
});

$('.admin-tabs').on('keydown', '.admin-tab', function (event) {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].indexOf(event.key) === -1) return;
  event.preventDefault();
  var available = ADMIN_TABS.filter(function (name) {
    return name !== 'bots' || viewerIsSuperAdmin;
  });
  var current = available.indexOf(currentAdminTab);
  var next = current;
  if (event.key === 'ArrowLeft') next = (current - 1 + available.length) % available.length;
  if (event.key === 'ArrowRight') next = (current + 1) % available.length;
  if (event.key === 'Home') next = 0;
  if (event.key === 'End') next = available.length - 1;
  navigateAdminTab(available[next]);
  $('#tab-' + available[next]).focus();
});

window.addEventListener('hashchange', function () {
  showAdminTab(location.hash.slice(1), true);
});

function associationEvidence(evidence) {
  return evidence
    .map(function (item) {
      return (
        ASSOCIATION_EVIDENCE_LABELS[item.kind] +
        '（' +
        ASSOCIATION_CONFIDENCE[item.confidence] +
        '，' +
        item.weight +
        ' 分）'
      );
    })
    .join('、');
}

async function fetchAssociationData(url) {
  var res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error('Account association request failed');
  return res.json();
}

function renderAssociationGroup(group) {
  var $details = $('<details>').addClass('security-record association-group');
  var $summary = $('<summary>').appendTo($details);
  $('<strong>')
    .text(group.accountCount + ' 个账号 · ' + group.deviceCount + ' 个浏览器或会话令牌')
    .appendTo($summary);
  $('<span>')
    .addClass('security-hint')
    .text('组内最低边分 ' + group.score + ' · 关联置信度 ' + ASSOCIATION_CONFIDENCE[group.confidence])
    .appendTo($summary);
  $('<span>')
    .addClass('association-meta security-hint')
    .text(associationEvidence(group.evidence))
    .appendTo($summary);
  $('<span>')
    .addClass('association-meta security-hint')
    .text('首次：' + fullTime(group.firstSeenAt) + ' · 最近：' + fullTime(group.lastSeenAt))
    .appendTo($summary);

  var detailUrl = ASSOCIATION_API + '/' + encodeURIComponent(group.id);
  var initialPage;
  function loadFirstPage() {
    if (!initialPage) {
      initialPage = fetchAssociationData(detailUrl).catch(function (error) {
        initialPage = undefined;
        throw error;
      });
    }
    return initialPage;
  }

  function addPager(key, parameter, label, renderItem) {
    var $list = $('<ul>').appendTo($details);
    var $status = $('<p>').attr('role', 'status').addClass('security-status').appendTo($details);
    var $more = $('<button type="button" class="btn btn-ghost btn-sm" hidden>').appendTo($details);
    var nextPage = 1;

    async function loadPage() {
      $more.prop('hidden', true);
      $status.text('正在加载' + label + '…');
      try {
        var data = await (nextPage === 1
          ? loadFirstPage()
          : fetchAssociationData(detailUrl + '?' + parameter + '=' + nextPage));
        var result = data[key];
        result.items.forEach(function (item) {
          renderItem($('<li>').appendTo($list), item);
        });
        $status.text('已显示 ' + $list.children().length + ' / ' + result.total + ' 个' + label);
        nextPage += 1;
        if ($list.children().length < result.total && result.items.length) {
          $more.text('加载更多' + label).prop('hidden', false);
        }
      } catch {
        $status.text(label + '加载失败。');
        $more.text('重试' + label).prop('hidden', false);
      }
    }

    $details.on('toggle', function () {
      if (this.open && !$status.text()) loadPage();
    });
    $more.on('click', loadPage);
  }

  addPager('accounts', 'page', '账号', function ($item, account) {
    $('<strong>').text(account.username).appendTo($item);
    $('<span>').addClass('security-hint').text(associationEvidence(account.evidence)).appendTo($item);
  });
  addPager('edges', 'edgePage', '关联边', function ($item, edge) {
    $('<strong>')
      .text(
        edge.accounts.join(' ↔ ') + ' · ' + edge.score + ' 分 · ' + ASSOCIATION_CONFIDENCE[edge.confidence],
      )
      .appendTo($item);
    $('<span>').addClass('security-hint').text(associationEvidence(edge.evidence)).appendTo($item);
  });
  return $details;
}

async function loadAccountAssociations(page) {
  var request = ++associationRequest;
  var $status = $('#association-status').text('正在加载分组…');
  var $groups = $('#association-groups').empty();
  $('#association-prev, #association-next, #association-retry').prop('hidden', true);
  $('#association-page').empty();
  try {
    var data = await fetchAssociationData(ASSOCIATION_API + '?page=' + page);
    if (request !== associationRequest) return;
    associationPage = data.page;
    $status.text(
      data.items.length ? '共 ' + data.total + ' 个分组，按账号数排序。' : '本页暂无账号关联记录。',
    );
    data.items.forEach(function (group) {
      $groups.append(renderAssociationGroup(group));
    });
    $('#association-page').text(data.total ? '第 ' + data.page + ' 页' : '');
    $('#association-prev').prop('hidden', data.page <= 1);
    $('#association-next').prop('hidden', data.page * data.pageSize >= data.total);
  } catch {
    if (request !== associationRequest) return;
    $status.text('分组加载失败。');
    $('#association-retry')
      .prop('hidden', false)
      .off('click')
      .on('click', function () {
        loadAccountAssociations(page);
      });
  }
}

$('#association-prev').on('click', function () {
  loadAccountAssociations(associationPage - 1);
});
$('#association-next').on('click', function () {
  loadAccountAssociations(associationPage + 1);
});

/* ---------- 顶部与仪表盘 ---------- */

async function loadViewer() {
  try {
    var res = await fetch('/api/auth/me', { cache: 'no-store' });
    if (!res.ok) {
      location.href = '/login';
      return false;
    }
    var data = await res.json();
    if (data.isAdmin !== true) {
      location.href = '/';
      return false;
    }
    currentUsername = data.username;
    viewerIsSuperAdmin = data.isSuperAdmin === true;
    $('#tab-bots').toggle(viewerIsSuperAdmin);
    $('#account-name').replaceWith(usernameLink(currentUsername));
    usernameEnsureColors([currentUsername]);
    return true;
  } catch (e) {
    return false;
  }
}

$('#back-home-btn').on('click', function () {
  location.href = '/';
});

async function loadDashboard() {
  try {
    var res = await fetch('/api/admin/security/dashboard', { cache: 'no-store' });
    if (!res.ok) throw new Error('仪表盘加载失败或无权限。');
    var data = await res.json();
    var summary = data.summary || {};
    var fields = {
      totalUsers: '#metric-total-users',
      activeBans: '#metric-active-bans',
      registrationsToday: '#metric-registrations-today',
      registrations7Days: '#metric-registrations-7-days',
      registrationBlocks24Hours: '#metric-registration-blocks',
      usernameAutoBans: '#metric-username-auto-bans',
      pendingBanEvasions: '#metric-pending-evasions',
      pendingReviews: '#metric-pending-reviews',
    };
    Object.keys(fields).forEach(function (key) {
      $(fields[key]).text(typeof summary[key] === 'number' ? summary[key] : 0);
    });
    $('#dashboard-last-scan').text(scanResultText(data.lastScan));
    var events = Array.isArray(data.recentEvents) ? data.recentEvents : [];
    var $body = $('#dashboard-events-body').empty();
    events.forEach(function (entry) {
      var $row = $('<tr></tr>').appendTo($body);
      $('<td></td>').text(fullTime(entry.at)).appendTo($row);
      $('<td></td>').text(securityEventLabel(entry.type)).appendTo($row);
      $('<td></td>')
        .text((entry.username || '-') + ' / ' + (entry.ip || '-'))
        .appendTo($row);
      $('<td></td>')
        .text(entry.action + '：' + entry.reason)
        .appendTo($row);
    });
    $('#dashboard-events-empty').toggle(events.length === 0);
  } catch (err) {
    $('#dashboard-last-scan').text(err.message);
  }
}

/* ---------- 用户管理 ---------- */

function roleLabel(user) {
  if (user.isSuperAdmin) return '超级管理员';
  if (user.isAdmin) return '管理员';
  return '用户';
}

function roleClass(user) {
  if (user.isSuperAdmin) return 'role-superadmin';
  if (user.isAdmin) return 'role-admin';
  return 'role-user';
}

function banStatusLabel(user) {
  var ban = user.ban;
  if (typeof user.bannedUntil === 'number') {
    var label = user.bannedUntil === -1 ? '永久封禁' : '封禁至 ' + fullTime(user.bannedUntil);
    if (ban) {
      label += '｜' + ban.type + '｜' + ban.reason;
      label += '｜起 ' + fullTime(ban.startedAt) + '｜触发 ' + fullTime(ban.triggeredAt);
      if (ban.evidence) label += '｜' + ban.evidence;
    }
    return label;
  }
  return '正常';
}

function canBan(user) {
  if (user.username === currentUsername || user.isSuperAdmin) return false;
  if (user.isAdmin && !viewerIsSuperAdmin) return false;
  return true;
}

function userIpValues(user) {
  return [user.registeredIp, user.lastIp]
    .concat(
      (user.ipHistory || []).map(function (item) {
        return item.ip;
      }),
    )
    .filter(Boolean);
}

function filteredUsers() {
  if (!userSearchQuery) return usersCache;
  var query = userSearchQuery.toLowerCase();
  return usersCache.filter(function (user) {
    return (
      user.username.toLowerCase().indexOf(query) !== -1 ||
      userIpValues(user).some(function (ip) {
        return ip.toLowerCase().indexOf(query) !== -1;
      })
    );
  });
}

function renderUsers() {
  var filtered = filteredUsers();
  var pageCount = Math.max(1, Math.ceil(filtered.length / USER_PAGE_SIZE));
  if (userPage > pageCount) userPage = pageCount;
  var pageItems = filtered.slice((userPage - 1) * USER_PAGE_SIZE, userPage * USER_PAGE_SIZE);
  var totalText = '共 ' + usersCache.length + ' 个用户';
  if (userSearchQuery) totalText += '，匹配 ' + filtered.length + ' 个';
  $('#users-total').text(totalText);
  $('#users-empty')
    .text(userSearchQuery ? '没有匹配的用户或 IP。' : '暂无用户。')
    .toggle(pageItems.length === 0);
  $('#users-pagination').toggle(pageCount > 1);
  $('#users-page-info').text('第 ' + userPage + ' / ' + pageCount + ' 页');
  $('#users-prev').prop('disabled', userPage <= 1);
  $('#users-next').prop('disabled', userPage >= pageCount);

  var $body = $('#users-body').empty();
  pageItems.forEach(function (user) {
    var $tr = $('<tr></tr>');
    if (typeof user.bannedUntil === 'number') $tr.addClass('row-banned');
    var $name = $('<td data-label="用户名"></td>').appendTo($tr);
    usernameLink(user.username, {
      colorClass: user.colorClass,
      title: user.title,
      admin: user.admin === true,
      banned: user.banned === true,
    }).appendTo($name);
    $('<td data-label="Rating"></td>').text(Math.round(user.rating)).appendTo($tr);
    $('<td data-label="注册时间"></td>').text(fullTime(user.createdAt)).appendTo($tr);
    $('<td data-label="注册 IP"></td>')
      .text(user.registeredIp || '尚未记录')
      .appendTo($tr);
    $('<td data-label="最近 IP / 时间"></td>')
      .text(
        user.lastIp
          ? user.lastIp + ' / ' + (user.lastIpAt ? fullTime(user.lastIpAt) : '尚未记录')
          : '尚未记录',
      )
      .appendTo($tr);
    $('<td data-label="最后在线"></td>')
      .text(user.lastSeenAt ? relativeTime(user.lastSeenAt) : '-')
      .attr('title', user.lastSeenAt ? fullTime(user.lastSeenAt) : '')
      .appendTo($tr);
    $('<td data-label="角色"></td>')
      .append($('<span class="role-badge"></span>').addClass(roleClass(user)).text(roleLabel(user)))
      .appendTo($tr);
    $('<td data-label="封禁详情"></td>').text(banStatusLabel(user)).appendTo($tr);
    var $ops = $('<td class="op-cell" data-label="操作"></td>').appendTo($tr);
    $('<button type="button" class="btn btn-ghost btn-sm" aria-haspopup="dialog">设备</button>')
      .on('click', function () {
        openDeviceDialog(user.username);
      })
      .appendTo($ops);
    if (!user.isSuperAdmin && user.username !== currentUsername) {
      if (typeof user.bannedUntil === 'number') {
        $('<button type="button" class="btn btn-secondary btn-sm">解除封禁</button>')
          .on('click', function () {
            unbanUser(user.username);
          })
          .appendTo($ops);
        if (user.ban && canBan(user)) {
          $('<button type="button" class="btn btn-ghost btn-sm">编辑封禁理由</button>')
            .on('click', function () {
              openBanDialog(user.username, { currentReason: user.ban.reason });
            })
            .appendTo($ops);
        }
      } else if (canBan(user)) {
        $('<button type="button" class="btn btn-danger btn-sm">封禁</button>')
          .on('click', function () {
            openBanDialog(user.username);
          })
          .appendTo($ops);
      }
      if (viewerIsSuperAdmin) {
        var granting = !user.isAdmin;
        $('<button type="button" class="btn btn-ghost btn-sm"></button>')
          .text(granting ? '授予管理员' : '撤销管理员')
          .on('click', function () {
            setAdmin(user.username, granting);
          })
          .appendTo($ops);
      }
    }
    $body.append($tr);
  });
}

function renderDeviceConfiguration(item) {
  var $item = $('<section class="device-config"></section>');
  $('<h4></h4>')
    .text('最近观测：' + fullTime(item.lastSeenAt))
    .appendTo($item);
  var $fields = $('<dl></dl>').appendTo($item);
  function field(label, value) {
    $('<dt></dt>').text(label).appendTo($fields);
    $('<dd></dd>')
      .text(value === '' || value == null ? '未记录' : value)
      .appendTo($fields);
  }
  var env = item.environment;
  if (env) {
    field('User-Agent', env.userAgent);
    field('平台', env.platform);
    field('浏览器', env.browserFamily + ' / 版本桶 ' + env.browserVersionBucket);
    field('操作系统', env.os);
    field('语言', env.languages.join('、'));
    field('时区', env.timeZone);
    field('屏幕', env.screen.width + ' × ' + env.screen.height);
    field('方向', env.screen.orientation);
    field('色深', env.screen.colorDepth + ' 位');
    field('DPR', String(env.screen.devicePixelRatio));
    field('CPU 逻辑核数', String(env.hardware.hardwareConcurrency));
    field('设备内存', env.hardware.deviceMemory == null ? null : env.hardware.deviceMemory + ' GiB');
    field('触控点', String(env.hardware.maxTouchPoints));
    var names = {
      webAssembly: 'WebAssembly',
      offscreenCanvas: 'OffscreenCanvas',
      webgl2: 'WebGL2',
      mediaSource: 'MediaSource',
      videoDecoder: 'VideoDecoder',
      sharedWorker: 'SharedWorker',
    };
    field(
      '平台能力',
      Object.keys(names)
        .map(function (key) {
          return names[key] + '：' + (env.capabilities[key] ? '支持' : '不支持');
        })
        .join('\n'),
    );
  } else {
    field('设备环境', null);
  }
  if (!item.renders.length) field('WebGL', null);
  item.renders.forEach(function (render) {
    field('WebGL 厂商', render.vendor);
    field('WebGL 渲染器', render.renderer);
  });
  return $item;
}

var deviceDialogRequest;

async function openDeviceDialog(username) {
  var dialog = document.getElementById('device-dialog');
  if (deviceDialogRequest) deviceDialogRequest.abort();
  var controller = new AbortController();
  deviceDialogRequest = controller;
  $('#device-dialog-title').text(username + ' 的设备配置');
  $('#device-dialog-items').empty();
  $('#device-dialog-status').text('正在加载设备配置…').show();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  try {
    var res = await fetch('/api/admin/users/' + encodeURIComponent(username) + '/device-observations', {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) throw new Error('Device observations unavailable');
    var data = await res.json();
    if (!dialog.open || controller.signal.aborted) return;
    $('#device-dialog-items').append(data.items.map(renderDeviceConfiguration));
    $('#device-dialog-status')
      .text('暂无设备配置记录。')
      .toggle(data.items.length === 0);
  } catch {
    if (dialog.open && !controller.signal.aborted) $('#device-dialog-status').text('设备配置加载失败。');
  }
}

$('#device-dialog').on('close', function () {
  if (this.open) return;
  if (deviceDialogRequest) deviceDialogRequest.abort();
  deviceDialogRequest = undefined;
  $('#device-dialog-items').empty();
});

async function loadUsers() {
  try {
    var res = await fetch('/api/admin/users', { cache: 'no-store' });
    if (!res.ok) {
      if (res.status === 403 || res.status === 401) location.href = '/';
      return;
    }
    var data = await res.json();
    viewerIsSuperAdmin = data.viewerIsSuperAdmin === true;
    $('#tab-bots').toggle(viewerIsSuperAdmin);
    usersCache = Array.isArray(data.items) ? data.items : [];
    usersLoaded = true;
    renderUsers();
  } catch (e) {
    // 加载失败不阻塞其他标签
  }
}

$('#user-search').on('input', function () {
  userSearchQuery = $(this).val().trim();
  userPage = 1;
  renderUsers();
});

$('#users-prev').on('click', function () {
  if (userPage > 1) {
    userPage--;
    renderUsers();
  }
});

$('#users-next').on('click', function () {
  userPage++;
  renderUsers();
});

async function unbanUser(username) {
  if (!confirm('确定解除对 ' + username + ' 的封禁吗？')) return;
  try {
    await apiPost('/api/admin/unban', { username: username });
    loadUsers();
    loadDashboard();
  } catch (err) {
    alert(err.message);
  }
}

async function setAdmin(username, granting) {
  var action = granting ? '授予' : '撤销';
  if (!confirm('确定' + action + ' ' + username + ' 的管理员权限吗？')) return;
  try {
    await apiPost('/api/admin/set-admin', { username: username, admin: granting });
    loadUsers();
  } catch (err) {
    alert(err.message);
  }
}

/* ---------- 封禁对话框 ---------- */

var banDialogOptions = {};
var banBusy = false;

function openBanDialog(username, options) {
  if (banBusy) return;
  banDialogOptions = options || {};
  var editing = 'currentReason' in banDialogOptions;
  $('#ban-target').text(username);
  $('#ban-title').text(editing ? '编辑封禁理由' : '封禁用户');
  $('#ban-confirm').text(editing ? '保存理由' : '确认封禁');
  $('#ban-dialog-mask .ban-create-field').toggle(!editing);
  $('#ban-duration').val('3600000');
  $('#ban-custom-hours').val('24');
  $('#ban-reason').val(banDialogOptions.defaultReason || '管理员手动封禁');
  $('#ban-custom-reason')
    .val(banDialogOptions.currentReason || '')
    .attr('placeholder', editing ? '请输入新理由' : '留空使用上方理由');
  $('#ban-custom-field').hide();
  $('#ban-error').hide();
  $('#ban-dialog-mask').css('display', 'flex');
}

function closeBanDialog() {
  $('#ban-dialog-mask').hide();
}

$('#ban-duration').on('change', function () {
  $('#ban-custom-field').toggle($(this).val() === 'custom');
});
$('#ban-cancel').on('click', function () {
  if (!banBusy) closeBanDialog();
});
$('#ban-confirm').on('click', async function () {
  if (banBusy) return;
  var username = $('#ban-target').text();
  var choice = $('#ban-duration').val();
  var editing = 'currentReason' in banDialogOptions;
  var customReason = $('#ban-custom-reason').val().trim();
  var payload = { username: username, reason: customReason || (editing ? '' : $('#ban-reason').val()) };
  if (banDialogOptions.eventId) payload.eventId = banDialogOptions.eventId;
  if (editing) {
    if (!customReason) return void $('#ban-error').text('请输入有效的封禁理由。').show();
  } else if (choice === 'permanent') {
    payload.permanent = true;
  } else if (choice === 'custom') {
    var hours = Number($('#ban-custom-hours').val());
    if (!Number.isFinite(hours) || hours <= 0) {
      $('#ban-error').text('请输入有效的自定义时长。').show();
      return;
    }
    payload.durationMs = Math.floor(hours * 3600000);
  } else {
    payload.durationMs = Number(choice);
  }
  banBusy = true;
  $('#ban-dialog-mask :input').prop('disabled', true);
  try {
    await apiPost(editing ? '/api/admin/ban/reason' : '/api/admin/ban', payload);
    closeBanDialog();
    loadUsers();
    loadDashboard();
    if (currentAdminTab === 'security') refreshSecurity();
  } catch (err) {
    $('#ban-error').text(err.message).show();
  } finally {
    banBusy = false;
    $('#ban-dialog-mask :input').prop('disabled', false);
  }
});

/* ---------- 用户名与注册安全 ---------- */

function contentEventText(entry) {
  if (entry.content) {
    var c = entry.content;
    return (
      '；' +
      (c.kind === 'post' ? '动态' : '评论') +
      '；post ' +
      c.postId +
      (c.commentId ? '；comment ' + c.commentId : '') +
      '；版本 ' +
      fullTime(c.versionTime) +
      (c.author && c.author !== entry.username ? '；原作者 ' + c.author : '') +
      '；原文：' +
      c.text
    );
  }
  if (entry.chat) {
    return (
      '；房间 ' +
      entry.chat.room +
      (entry.chat.gameId ? '；对局 ' + entry.chat.gameId : '') +
      '；原文：' +
      entry.chat.text
    );
  }
  if (entry.contentResult) {
    var r = entry.contentResult;
    return (
      '；完成 ' +
      fullTime(r.completedAt) +
      '；扫描 ' +
      r.scanned +
      '（动态 ' +
      r.posts +
      '，评论 ' +
      r.comments +
      '）；命中 ' +
      r.hits +
      '；游标 ' +
      r.cursor.time
    );
  }
  return '';
}

function resolutionText(entry) {
  if (!entry.resolution) return entry.action === 'flag_for_review' ? '；待人工复核' : '';
  return (
    '；' +
    (entry.resolution === 'ignored' ? '已忽略' : '已封禁') +
    ' · ' +
    entry.reviewedBy +
    ' · ' +
    fullTime(entry.reviewedAt)
  );
}

function jumpToUser(username) {
  $('#user-search').val(username);
  userSearchQuery = username;
  userPage = 1;
  navigateAdminTab('users');
  renderUsers();
}

function renderPendingReviews(items) {
  var $queue = $('#security-pending').empty();
  if (!items.length) $('<p class="panel-empty">暂无待人工复核事件。</p>').appendTo($queue);
  items.forEach(function (entry) {
    var $card = $('<article class="security-record review-card">').appendTo($queue);
    $('<h4>')
      .text(securityEventLabel(entry.type) + ' · ' + (entry.username || '未知用户'))
      .appendTo($card);
    $('<p>')
      .text(
        fullTime(entry.at) +
          '；' +
          entry.reason +
          (entry.ip ? '；IP ' + entry.ip : '') +
          contentEventText(entry),
      )
      .appendTo($card);
    var $actions = $('<div class="security-record-links">').appendTo($card);
    if (entry.type === 'possible_ban_evasion') {
      [entry.username]
        .concat(entry.relatedUsernames || [])
        .filter(Boolean)
        .forEach(function (username) {
          $('<button type="button" class="btn btn-ghost btn-sm review-user">')
            .text(username)
            .on('click', function () {
              jumpToUser(username);
            })
            .appendTo($actions);
        });
    }
    $('<button type="button" class="btn btn-ghost btn-sm">忽略</button>')
      .on('click', async function () {
        var $buttons = $actions.find('button').prop('disabled', true);
        try {
          await apiPost('/api/admin/security/ignore', { eventId: entry.id });
          refreshSecurity();
          loadDashboard();
        } catch (err) {
          $('#security-review-error').text(err.message);
          $buttons.prop('disabled', false);
        }
      })
      .appendTo($actions);
    if (entry.username) {
      var defaultReason =
        entry.type === 'username_manual_review'
          ? '用户名违反社区规范'
          : entry.type === 'possible_ban_evasion'
            ? '规避封禁'
            : '发布不当言论';
      $('<button type="button" class="btn btn-danger btn-sm">一键封禁</button>')
        .on('click', function () {
          openBanDialog(entry.username, { eventId: entry.id, defaultReason: defaultReason });
        })
        .appendTo($actions);
    }
  });
}

async function loadPendingReviews() {
  var id = ++reviewRequest;
  try {
    var res = await fetch('/api/admin/security/pending', { cache: 'no-store' });
    if (!res.ok) throw new Error('待人工复核队列加载失败或无权限。');
    var data = await res.json();
    if (id !== reviewRequest) return;
    $('#security-review-error').empty();
    renderPendingReviews(data.items || []);
  } catch (err) {
    if (id === reviewRequest) $('#security-review-error').text(err.message);
  }
}

function renderSecurityEvents() {
  var $body = $('#security-events-body').empty();
  securityEventsCache.forEach(function (entry) {
    var $row = $('<tr></tr>').appendTo($body);
    $('<td></td>').text(fullTime(entry.at)).appendTo($row);
    $('<td></td>').text(securityEventLabel(entry.type)).appendTo($row);
    $('<td></td>')
      .text(
        (entry.username || '-') +
          (entry.relatedUsernames && entry.relatedUsernames.length
            ? ' ↔ ' + entry.relatedUsernames.join(', ')
            : ''),
      )
      .appendTo($row);
    $('<td></td>')
      .text(entry.ip || '-')
      .appendTo($row);
    $('<td></td>')
      .text(
        entry.action +
          '：' +
          entry.reason +
          (entry.result ? '；' + scanResultText(entry.result) : '') +
          contentEventText(entry) +
          resolutionText(entry),
      )
      .appendTo($row);
  });
  $('#security-events-empty').toggle(securityEventsCache.length === 0);

  var $blocks = $('#security-blocks').empty();
  var blocks = securityEventsCache.filter(function (entry) {
    return entry.type === 'registration_rate_limited';
  });
  if (!blocks.length) $('<p class="panel-empty"></p>').text('暂无批量注册拦截。').appendTo($blocks);
  blocks.forEach(function (entry) {
    $('<div class="security-record"></div>')
      .text(fullTime(entry.at) + '；' + entry.ip + '；尝试用户名 ' + entry.username)
      .appendTo($blocks);
  });
}

async function loadSecurityEvents(older) {
  var id = ++securityRequest;
  $('#security-more').prop('disabled', true);
  try {
    var query = new URLSearchParams({
      type: $('#security-type').val(),
      username: $('#security-username').val().trim(),
      ip: $('#security-ip').val().trim(),
      resolution: $('#security-resolution').val(),
    });
    if (older && securityBefore) query.set('before', securityBefore);
    var res = await fetch('/api/admin/security/events?' + query, { cache: 'no-store' });
    if (!res.ok) throw new Error('安全事件加载失败或无权限。');
    var data = await res.json();
    if (id !== securityRequest) return;
    securityEventsCache = (older ? securityEventsCache : []).concat(data.items || []);
    securityBefore = data.nextBefore || null;
    $('#security-more').prop('hidden', !securityBefore);
    $('#security-error').text('');
    renderSecurityEvents();
  } catch (err) {
    if (id === securityRequest) $('#security-error').text(err.message);
  } finally {
    if (id === securityRequest) $('#security-more').prop('disabled', false);
  }
}

function refreshSecurity() {
  loadPendingReviews();
  loadSecurityEvents(false);
}

$('#security-search').on('click', refreshSecurity);
$('#security-more').on('click', function () {
  loadSecurityEvents(true);
});

/* ---------- 聊天审计 ---------- */

var chatBefore = null;
async function loadChatAudit(older) {
  if (!older) chatBefore = null;
  var query = new URLSearchParams({
    username: $('#chat-user').val().trim(),
    room: $('#chat-room').val().trim(),
    candidates: $('#chat-candidates').prop('checked') ? '1' : '0',
  });
  if (chatBefore) query.set('before', String(chatBefore));
  try {
    var res = await fetch('/api/admin/chat-audit?' + query, { cache: 'no-store' });
    if (!res.ok) throw new Error('审计查询失败或无权限。');
    var data = await res.json();
    var $body = $('#chat-body').empty();
    data.items.forEach(function (entry) {
      var $tr = $('<tr></tr>').appendTo($body);
      $('<td class="chat-audit-meta" data-label="时间 / 房间 / 对局"></td>')
        .text(fullTime(entry.at) + ' / ' + entry.room + ' / ' + (entry.gameId || '-'))
        .appendTo($tr);
      $('<td class="chat-audit-user" data-label="用户"></td>').text(entry.username).appendTo($tr);
      $('<td class="chat-audit-text" data-label="公开聊天"></td>').text(entry.text).appendTo($tr);
      var $review = $('<td class="chat-audit-review" data-label="复核"></td>').appendTo($tr);
      if (entry.candidateAt) {
        $('<p class="chat-audit-evidence"></p>')
          .text(
            '进房 ' +
              fullTime(entry.joinedAt) +
              '；离开 ' +
              fullTime(entry.candidateAt) +
              '；限聊至 ' +
              fullTime(entry.mutedUntil),
          )
          .appendTo($review);
        if (entry.reviewedAt) {
          $('<p class="chat-audit-reviewed"></p>')
            .text(entry.reviewedBy + ' 已解除 / 复核 ' + fullTime(entry.reviewedAt))
            .appendTo($review);
        } else {
          $('<button type="button" class="btn btn-secondary btn-sm">解除限聊 / 误判</button>')
            .on('click', async function () {
              try {
                await apiPost('/api/admin/chat-release', { username: entry.username });
                loadChatAudit(false);
              } catch (err) {
                $('#chat-error').text(err.message);
              }
            })
            .appendTo($review);
        }
      }
    });
    if (data.items.length) chatBefore = data.items[data.items.length - 1].id;
    $('#chat-older').prop('disabled', data.items.length < 100);
    $('#chat-error').text(
      data.items.length ? '本页 ' + data.items.length + ' 条；请勿外传聊天审计内容。' : '无匹配记录。',
    );
    chatLoaded = true;
  } catch (err) {
    $('#chat-error').text(err.message);
  }
}

$('#chat-release-user').on('click', async function () {
  var username = $('#chat-user').val().trim();
  if (!username) {
    $('#chat-error').text('请先填写精确用户名。');
    return;
  }
  try {
    await apiPost('/api/admin/chat-release', { username: username });
    await loadChatAudit(false);
  } catch (err) {
    $('#chat-error').text(err.message);
  }
});
$('#chat-search').on('click', function () {
  loadChatAudit(false);
});
$('#chat-older').on('click', function () {
  loadChatAudit(true);
});

/* ---------- 策略 Bot（仅超级管理员） ---------- */

var botsCache = [];
var botTemplatesCache = [];

function showBotError(message) {
  $('#bot-error').text(message).toggle(Boolean(message));
}

function renderBotTemplates() {
  var $select = $('#bot-template').empty();
  botTemplatesCache.forEach(function (tpl) {
    $('<option></option>')
      .attr('value', tpl.id)
      .text(tpl.name + (tpl.description ? '（' + tpl.description + '）' : ''))
      .appendTo($select);
  });
  var hasTemplate = botTemplatesCache.length > 0;
  $('#bot-start-btn').prop('disabled', !hasTemplate);
  if (!hasTemplate)
    showBotError('未发现可托管的 Bot 模板（bot-template/ 下缺少 strategy.js 或 server-bot.js）。');
}

async function loadBotTemplates() {
  try {
    var res = await fetch('/api/admin/bot-templates', { cache: 'no-store' });
    if (!res.ok) return;
    var data = await res.json();
    botTemplatesCache = Array.isArray(data.items) ? data.items : [];
    renderBotTemplates();
  } catch (e) {
    // 加载失败不阻塞页面
  }
}

function renderBots() {
  var $body = $('#bots-body').empty();
  $('#bots-empty').toggle(botsCache.length === 0);
  botsCache.forEach(function (bot) {
    var $tr = $('<tr></tr>');
    usernameLink(bot.username).appendTo($('<td data-label="用户名"></td>').appendTo($tr));
    usernameEnsureColors([bot.username]);
    $('<td data-label="房间"></td>').text(bot.room).appendTo($tr);
    $('<td data-label="模板"></td>').text(bot.template).appendTo($tr);
    var inputs = {};
    [
      ['allowTeam', '组队'],
      ['allowFog', '迷雾远征'],
      ['allowMultiLine', '多线争锋'],
      ['allowSimple', '简单和极易模式'],
    ].forEach(function (item) {
      var key = item[0];
      inputs[key] = $('<input type="checkbox" />')
        .prop('checked', bot[key] === true)
        .attr('aria-label', bot.username + ' 允许' + item[1]);
      $('<td></td>').attr('data-label', item[1]).append(inputs[key]).appendTo($tr);
    });
    inputs.simpleDeltaRating = $('<input type="number" min="0" max="4000" step="1" required />')
      .val(bot.simpleDeltaRating)
      .attr('aria-label', bot.username + ' 简单和极易模式 Rating 门槛差值');
    $('<td data-label="简单和极易模式 Rating 门槛差值"></td>').append(inputs.simpleDeltaRating).appendTo($tr);
    $('<td data-label="启动时间"></td>').text(fullTime(bot.startedAt)).appendTo($tr);
    $('<td data-label="连接状态"></td>')
      .append(
        $('<span class="bot-conn"></span>')
          .addClass(bot.connected ? 'on' : 'off')
          .text(bot.connected ? '已连接' : '未连接'),
      )
      .appendTo($tr);
    var $ops = $('<td class="op-cell" data-label="操作"></td>');
    $('<button type="button" class="btn btn-secondary btn-sm">保存配置</button>')
      .on('click', function () {
        updateBot(bot, inputs, $tr);
      })
      .appendTo($ops);
    $('<button type="button" class="btn btn-danger btn-sm">停止</button>')
      .on('click', function () {
        stopBot(bot);
      })
      .appendTo($ops);
    $tr.append($ops);
    $body.append($tr);
  });
}

async function updateBot(bot, inputs, $row) {
  var deltaInput = inputs.simpleDeltaRating[0];
  if (!deltaInput.reportValidity()) return;
  $row.find('input, button').prop('disabled', true);
  try {
    await apiPost('/api/admin/bots/config', {
      id: bot.id,
      allowTeam: inputs.allowTeam.prop('checked'),
      allowFog: inputs.allowFog.prop('checked'),
      allowMultiLine: inputs.allowMultiLine.prop('checked'),
      allowSimple: inputs.allowSimple.prop('checked'),
      simpleDeltaRating: deltaInput.valueAsNumber,
    });
    showBotError('');
    loadBots();
  } catch (err) {
    $row.find('input, button').prop('disabled', false);
    showBotError(err.message);
  }
}

async function loadBots() {
  try {
    var res = await fetch('/api/admin/bots', { cache: 'no-store' });
    if (!res.ok) return;
    var data = await res.json();
    botsCache = Array.isArray(data.items) ? data.items : [];
    botsLoaded = true;
    renderBots();
  } catch (e) {
    // 加载失败不阻塞页面
  }
}

async function startBot() {
  var username = $('#bot-username').val().trim();
  var room = $('#bot-room').val().trim();
  var template = $('#bot-template').val();
  if (!username || !room) {
    showBotError('请填写用户名与房间号。');
    return;
  }
  if (!template) {
    showBotError('请选择 Bot 模板。');
    return;
  }
  var deltaInput = $('#bot-simple-delta-rating')[0];
  if (!deltaInput.reportValidity()) return;
  try {
    await apiPost('/api/admin/bots/start', {
      username: username,
      room: room,
      template: template,
      allowTeam: $('#bot-allow-team').prop('checked'),
      allowFog: $('#bot-allow-fog').prop('checked'),
      allowMultiLine: $('#bot-allow-multi-line').prop('checked'),
      allowSimple: $('#bot-allow-simple').prop('checked'),
      simpleDeltaRating: deltaInput.valueAsNumber,
    });
    showBotError('');
    $('#bot-room').val('');
    loadBots();
  } catch (err) {
    showBotError(err.message);
  }
}

async function stopBot(bot) {
  if (!confirm('确定停止 ' + bot.username + '（房间 ' + bot.room + '）的策略 Bot 吗？')) return;
  try {
    await apiPost('/api/admin/bots/stop', { id: bot.id });
    loadBots();
  } catch (err) {
    alert(err.message);
  }
}

$('#bot-start-btn').on('click', startBot);
$('#bots-refresh-btn').on('click', loadBots);

/* ---------- 初始化 ---------- */

showAdminTab(location.hash.slice(1) || 'dashboard', false);
loadViewer().then(function (ok) {
  if (!ok) return;
  showAdminTab(location.hash.slice(1) || 'dashboard', true);
});
