function applyReplayFogView() {
  var history = replay_data.vision.get(replay_view_team);
  var filtered = history && (history.omniscientFrom === null || cur_turn < history.omniscientFrom);
  for (var row = 0; row < n; row++)
    for (var col = 0; col < m; col++) {
      var cell = row * m + col;
      var fogState = replayFogAt(history, replay_data.meta.fog_mode, cell, cur_turn);
      fog[row][col] = fogState;
      if (fogState === 1) {
        replay_building_memory[cell] = replayMemoryAt(history.buildings.get(cell), cur_turn);
        fog_color[cell] = replayMemoryAt(history.colors.get(cell), cur_turn);
      } else {
        var cellType = grid_type[row][col];
        fog_color[cell] = filtered && fogState === 0 && cellType < 200 ? cellType % 50 : 0;
      }
    }
}
function replayBuildingCode(cellType) {
  return cellType >= 50 && cellType < 150 && cellType % 50 > 0 ? cellType : 0;
}
// 排行榜兵力/领土列宽锁定（issue #93）：把本帧显示的最大位数并入锁定值
// （只增不减、封顶 LB_LOCK_DIGITS_MAX），锁定值变化时经 CSS 变量下发列宽。
function lockLeaderboardColumnDigits(armyDigits, landDigits) {
  var a = Math.min(LB_LOCK_DIGITS_MAX, Math.max(lb_lock_digits.army, armyDigits));
  var l = Math.min(LB_LOCK_DIGITS_MAX, Math.max(lb_lock_digits.land, landDigits));
  if (a == lb_lock_digits.army && l == lb_lock_digits.land) return;
  lb_lock_digits.army = a;
  lb_lock_digits.land = l;
  applyLeaderboardColumnLock();
}

// 按锁定位数下发列宽：ch 以数字「0」宽度计，另加 0.5ch 抵消非等宽字体
// 数字的宽度差（最宽数字通常为 0/8），宁可略宽不要跳动。
function applyLeaderboardColumnLock() {
  var el = document.getElementById('game-leaderboard');
  if (!el) return;
  el.style.setProperty('--lb-army-w', lb_lock_digits.army + 0.5 + 'ch');
  el.style.setProperty('--lb-land-w', lb_lock_digits.land + 0.5 + 'ch');
}

// 新对局/新回放开局时清除锁定（main.js init_map 统一调用）。
function resetLeaderboardColumnLock() {
  lb_lock_digits.army = 0;
  lb_lock_digits.land = 0;
  var el = document.getElementById('game-leaderboard');
  if (!el) return;
  el.style.removeProperty('--lb-army-w');
  el.style.removeProperty('--lb-land-w');
}

function render() {
  setRoomTopLeftVisible(false);
  $('#menu').css('display', 'none');
  $('#game-starting').css('display', 'none');
  $('#game').css('display', '');
  for (var d = 0; d < 4; d++) {
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < m; j++) {
        have_route[d][i][j] = false;
      }
    }
  }
  for (var i = 0; i < n; i++) {
    for (var j = 0; j < m; j++) {
      have_build[i][j] = '';
    }
  }
  // 遍历唯一大队列绘制待发箭头。
  for (var i = 0; !is_replay && i < route.length; i++) {
    var queued = route[i];
    if (queued.build) {
      // 同一格可能同时排有“建指挥所 + 升级主城”两步，角标需要累积
      var prevBuild = have_build[queued.x][queued.y];
      if (prevBuild.indexOf(queued.build) < 0) have_build[queued.x][queued.y] = prevBuild + queued.build;
    } else {
      have_route[queued.d][queued.x][queued.y] = true;
    }
  }
  var displayGrid = grid_type;
  var displayArmy = army_cnt;
  var ownSelected =
    selx >= 0 &&
    sely >= 0 &&
    player > 0 &&
    !fog[selx][sely] &&
    displayGrid[selx][sely] < 200 &&
    displayGrid[selx][sely] % 50 == player;
  var canAttackFromSelected = selx >= 0 && sely >= 0 && (ownSelected || (!is_replay && anyRouteQueued()));
  const secondarySelection = new Set(extra_selected_cells.map(([row, col]) => row * m + col));
  const showControlGroups = !is_replay && player > 0;
  for (var i = 0; i < n; i++) {
    for (var j = 0; j < m; j++) {
      var cls = 's' + scale,
        txt = '';
      var fogState = fog[i][j];
      const groupLabel =
        showControlGroups && fogState === 0 ? control_group_labels.get(i * m + j) : undefined;
      var cellType = displayGrid[i][j];
      var cellArmy = displayArmy[i][j];
      var memoryType = is_replay && fogState === 1 ? replay_building_memory[i * m + j] || 0 : 0;
      if (fogState === 2) cellType = 200;
      else if (is_replay && fogState === 1) {
        if (memoryType) cellType = memoryType;
        else if (cellType >= 150 && cellType < 200) cellType = 204;
        else if (cellType !== 201 && cellType !== 204) cellType = 200;
      }
      var fogMemory = fogState === 1 && replayBuildingCode(cellType) > 0;
      var cellIsolated = fogState ? 0 : isolated[i][j];

      if (cellType < 200) {
        if (cellType < 50) {
          cls += ' c' + cellType;
        } else if (cellType < 100) {
          cls += ' c' + (cellType - 50) + ' city';
        } else if (cellType < 150) {
          cls += ' c' + (cellType - 100) + ' general';
        } else if (cellType < 200) {
          cls += ' c' + (cellType - 150) + ' swamp';
        }
        if (!fogState && cellType % 50 == player) {
          cls += ' selectable';
        }
        if (cellIsolated) {
          cls += ' isolated';
          if (cellIsolated === 1) cls += ' isolated-fresh';
        }
        if (!fogState && (cellArmy || cellType == 50)) {
          txt = String(cellArmy);
          // 兵力数字超过 4 位时按位数档缩小字体（issue #116）：只缩不放大，
          // ≤4 位维持默认字号。
          var armyShrink = armyCountShrinkClass(txt.length);
          if (armyShrink) txt = '<span class="' + armyShrink + '">' + txt + '</span>';
        }
      } else if (cellType == 200) {
        cls += ' empty';
      } else if (cellType == 201) {
        cls += ' mountain empty';
      } else if (cellType == 204) {
        cls += ' swamp';
      }
      var memoryColor = fogState === 1 ? fog_color?.[i * m + j] : 0;
      if (memoryColor && !fogMemory) cls += ' c' + memoryColor;
      if (fogState === 1) cls += ' fog';
      else if (fogState === 2) cls += ' fog-unexplored';
      if (fogMemory) cls += ' fog-memory';
      if (memoryColor) cls += ' fog-color-memory';
      if (!fogState && i == selx && j == sely) {
        if (selt == 1) {
          cls += ' selected';
        } else {
          cls += ' selected selected50';
          if (secondarySelection.size) cls += ' selected-group-primary';
          else txt = '50%';
        }
      } else if (!fogState && secondarySelection.has(i * m + j)) {
        cls += ' selected-secondary';
      } else if (
        !fogState &&
        canAttackFromSelected &&
        Math.abs(i - selx) + Math.abs(j - sely) == 1 &&
        cellType != 201
      ) {
        cls += ' attackable';
      }
      if (txt.length > 0 && scale == 1) txt = '<div class="txt">' + txt + '</div>';
      if (groupLabel !== undefined && txt && scale <= 2) {
        txt = '<div class="control-group-army">' + txt + '</div>';
      }
      if (fogState) txt = '';
      for (var d = 0; d < 4; d++)
        if (fogState !== 2 && have_route[d][i][j]) {
          if (scale > 1) txt += '<div class="' + dire_class[d] + '">' + dire_char[d] + '</div>';
          else txt += '<div class="' + dire_class[d] + '"><div class="txt">' + dire_char[d] + '</div></div>';
        }
      if (fogState !== 2 && have_build[i][j]) {
        var hasB = have_build[i][j].indexOf('b') >= 0;
        var hasC = have_build[i][j].indexOf('c') >= 0;
        if (hasB) txt += '<div class="build-badge build-b' + (hasC ? ' with-c' : '') + '"></div>';
        if (hasC) txt += '<div class="build-badge build-c"></div>';
      }
      if (groupLabel !== undefined) {
        cls += ' has-control-group';
        txt += '<span class="control-group-label" title="' + groupLabel + '">' + groupLabel + '</span>';
      }
      // 格子元素走 init_map 构建的缓存表（issue #87）：避免每帧每格两次
      // id 选择器查找；cell_html 影子表避免每帧 innerHTML 序列化读取。
      var cell = cell_elems[i][j];
      if (cell.className != cls) {
        cell.className = cls;
      }
      if (cell_html[i][j] != txt) {
        cell.innerHTML = txt;
        cell_html[i][j] = txt;
      }
    }
  }
}

function acknowledgeRoute(seqs, droppedSeqs) {
  if (!Array.isArray(seqs) || !seqs.length || !route.length || is_replay) return;
  const removed = new Set(seqs);
  const dropped = new Set(Array.isArray(droppedSeqs) ? droppedSeqs : []);
  if (
    player > 0 &&
    dropped.size &&
    route.some((op) => !op.build && removed.has(op.seq) && dropped.has(op.seq))
  ) {
    const arrivals = new Map();
    for (const op of route) {
      if (op.build) continue;
      const step = dire[op.d];
      if (!step) continue;
      const destination = (op.x + step.x) * m + op.y + step.y;
      const incoming = arrivals.get(destination);
      if (incoming) incoming.push(op);
      else arrivals.set(destination, [op]);
    }
    const selected = getSelectedCells();
    const selectedKeys = new Set(selected.map(([row, col]) => row * m + col));
    const rollback = selected.map((cell) => {
      const [row, col] = cell;
      if (fog[row][col] !== 1) return cell;
      let candidate = cell;
      let key = row * m + col;
      let beforeSeq = Infinity;
      const visited = new Set();
      while (!visited.has(key)) {
        visited.add(key);
        const incoming = arrivals.get(key)?.filter((op) => op.seq < beforeSeq);
        if (!incoming?.length) return candidate;
        if (incoming.length !== 1) return cell;
        const [op] = incoming;
        if (removed.has(op.seq)) {
          if (!dropped.has(op.seq)) return candidate;
          candidate = [op.x, op.y];
        } else if (candidate !== cell) {
          return candidate;
        }
        key = op.x * m + op.y;
        beforeSeq = op.seq;
      }
      return cell;
    });
    const counts = new Map();
    for (const [row, col] of rollback) {
      const key = row * m + col;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    setSelectedCells(
      rollback.map((cell, index) => {
        const key = cell[0] * m + cell[1];
        return selectedKeys.has(key) || counts.get(key) > 1 ? selected[index] : cell;
      }),
    );
  }
  route = route.filter((op) => !removed.has(op.seq));
}

function update(data, options) {
  if (typeof data.replay != 'undefined') replay_id = data.replay;
  if (!is_replay) {
    game_ended = Boolean(data.game_end);
    // 迷雾对局的帧始终携带 fog 数组（全视野接收者为全 0），据此判定是否显示观战视角选择。
    match_has_fog = typeof data.fog != 'undefined';
  }
  if (data.is_diff) {
    for (var i = 0; i * 2 < data.grid_type.length; i++) {
      var t = data.grid_type[i * 2];
      grid_type[parseInt(t / m)][t % m] = data.grid_type[i * 2 + 1];
    }
    for (var i = 0; i * 2 < data.army_cnt.length; i++) {
      var t = data.army_cnt[i * 2];
      army_cnt[parseInt(t / m)][t % m] = data.army_cnt[i * 2 + 1];
    }
    if (data.isolated) {
      for (var i = 0; i * 2 < data.isolated.length; i++) {
        var t = data.isolated[i * 2];
        isolated[parseInt(t / m)][t % m] = data.isolated[i * 2 + 1];
      }
    }
    if (data.fog) {
      for (var i = 0; i * 2 < data.fog.length; i++) {
        var t = data.fog[i * 2];
        fog[parseInt(t / m)][t % m] = data.fog[i * 2 + 1];
      }
    }
    if (data.fog_color) {
      for (var offset = 0; offset < data.fog_color.length; offset += 2) {
        fog_color[data.fog_color[offset]] = data.fog_color[offset + 1];
      }
    } else if (!is_replay) {
      fog_color = null;
    }
  } else {
    for (var i = 0, t = 0; i < n; i++) {
      for (var j = 0; j < m; j++) {
        grid_type[i][j] = data.grid_type[t++];
      }
    }
    for (var i = 0, t = 0; i < n; i++) {
      for (var j = 0; j < m; j++) {
        army_cnt[i][j] = data.army_cnt[t++];
      }
    }
    if (data.isolated) {
      for (var i = 0, t = 0; i < n; i++) {
        for (var j = 0; j < m; j++) {
          isolated[i][j] = data.isolated[t++];
        }
      }
    }
    if (data.fog) {
      for (var i = 0, t = 0; i < n; i++) {
        for (var j = 0; j < m; j++) {
          fog[i][j] = data.fog[t++];
        }
      }
    }
    if (!is_replay) {
      fog_color = data.fog_color ? Uint8Array.from(data.fog_color) : null;
    }
  }
  if (is_replay && !options?.silent) applyReplayFogView();
  if (options && options.silent) {
    // 回放跳转的中间帧（issue #87）：只应用上面的局面补丁，视野查询、
    // render()、排行榜/统计图/回合计数器等界面刷新留待落点帧的完整
    // update() 一次处理（见 replay-controls.js jumpToFrame）。
    return;
  }
  if (player > 0) {
    var general_seen = {},
      general_new = Array();
    for (var i = 0; i < n; i++) {
      for (var j = 0; j < m; j++) {
        if (grid_type[i][j] >= 100 && grid_type[i][j] < 150 && grid_type[i][j] % 50 == player) {
          var gkey = i + '_' + j;
          general_seen[gkey] = true;
          if (general_order.indexOf(gkey) == -1) general_new.push(gkey);
        }
      }
    }
    var general_kept = Array();
    for (var i = 0; i < general_order.length; i++) {
      if (general_seen[general_order[i]]) general_kept.push(general_order[i]);
    }
    general_order = general_kept.concat(general_new);
  }
  acknowledgeRoute(data.lst_moves, data.dropped_moves);
  render();
  lb = data.leaderboard.sort(function (a, b) {
    if (a.army != b.army) return a.army > b.army ? -1 : 1;
    if (a.land != b.land) return a.land > b.land ? -1 : 1;
    if (a.class_ == 'dead') return a.dead > b.dead ? -1 : 1;
    return 0;
  });
  // 聊天色块门闸（core-globals.js 声明）按 uid 查榜：在榜且未淘汰才给色。
  gameLeaderboard = lb;
  // 排行榜名字统一走用户名组件：批量补齐参赛者 rating 颜色（带缓存与去重，热路径零请求）。
  usernameEnsureColors(
    lb.map(function (entry) {
      return entry.uid;
    }),
  );
  var teamGame = fogTeamGame(lb);
  var showTeams = is_replay || teamGame;
  var th = '<tr>' + (showTeams ? '<td>队伍</td>' : '') + '<td>玩家</td><td>兵力</td><td>领土</td></tr>';
  // 组队局回放：团队合并展示——每队一个整体条目显示团队总兵力并
  // 按总兵力排序，队内成员按兵力排序紧随其后（成员行显示真实用户名）。
  var mergeTeams = is_replay && teamGame;
  // 本帧实际显示数值的最大位数（issue #93 列宽锁定）：组队合并局按团队合计
  // 统计（成员行数值不超过本队合计），非合并局按个人条目统计。
  var frameArmyDigits = 1,
    frameLandDigits = 1;
  if (mergeTeams) {
    var teamGroups = [];
    var teamGroupIndex = {};
    for (var i = 0; i < lb.length; i++) {
      var t = lb[i].team;
      if (typeof teamGroupIndex[t] == 'undefined') {
        teamGroupIndex[t] = teamGroups.length;
        teamGroups.push({ team: t, army: 0, land: 0, allDead: true, colorId: lb[i].id, members: [] });
      }
      var g = teamGroups[teamGroupIndex[t]];
      g.army += lb[i].army;
      g.land += lb[i].land;
      g.colorId = Math.min(g.colorId, lb[i].id);
      if (lb[i].class_ != 'dead') g.allDead = false;
      g.members.push(lb[i]);
    }
    teamGroups.sort(function (a, b) {
      if (a.army != b.army) return b.army - a.army;
      if (a.land != b.land) return b.land - a.land;
      return a.team - b.team;
    });
    for (var i = 0; i < teamGroups.length; i++) {
      var g = teamGroups[i];
      g.members.sort(function (a, b) {
        if (a.army != b.army) return b.army - a.army;
        if (a.land != b.land) return b.land - a.land;
        return a.id - b.id;
      });
      frameArmyDigits = Math.max(frameArmyDigits, String(g.army).length);
      frameLandDigits = Math.max(frameLandDigits, String(g.land).length);
      th +=
        '<tr class="lb-team' +
        (g.allDead ? ' dead' : '') +
        '"><td>' +
        g.team +
        '</td><td class="leaderboard-name c' +
        g.colorId +
        '">' +
        fogTeamName(g.team) +
        '</td><td class="lb-army">' +
        g.army +
        '</td><td class="lb-land">' +
        g.land +
        '</td></tr>';
      for (var j = 0; j < g.members.length; j++) {
        var mb = g.members[j];
        // 成员名：统一用户名组件（rating 颜色 + 点击跳主页）；td 保留 .cN 作局内配色色块。
        // 未经真人客户端认证的连接显示「[AI] 」前缀（仅实时对局帧携带该标记）。
        th +=
          '<tr class="lb-member ' +
          mb.class_ +
          '"><td></td><td class="leaderboard-name c' +
          mb.id +
          '">' +
          (mb.ai ? '[AI] ' : '') +
          usernameLinkHtml(mb.uid) +
          '</td><td class="lb-army">' +
          mb.army +
          '</td><td class="lb-land">' +
          mb.land +
          '</td></tr>';
      }
    }
  } else {
    for (var i = 0; i < lb.length; i++) {
      // 名字列：统一用户名组件（rating 颜色 + 点击跳主页）；td 保留 .cN 作局内配色色块。
      // 未经真人客户端认证的连接显示「[AI] 」前缀（仅实时对局帧携带该标记）。
      var nameCell = (lb[i].ai ? '[AI] ' : '') + usernameLinkHtml(lb[i].uid);
      frameArmyDigits = Math.max(frameArmyDigits, String(lb[i].army).length);
      frameLandDigits = Math.max(frameLandDigits, String(lb[i].land).length);
      th +=
        '<tr class="' +
        lb[i].class_ +
        '">' +
        (showTeams ? '<td>' + lb[i].team + '</td>' : '') +
        '<td class="leaderboard-name c' +
        lb[i].id +
        '">' +
        nameCell +
        '</td><td class="lb-army">' +
        lb[i].army +
        '</td><td class="lb-land">' +
        lb[i].land +
        '</td></tr>';
    }
  }
  // 兵力/领土列宽锁定（issue #93）：并入本帧最大位数，只增不减。
  lockLeaderboardColumnDigits(frameArmyDigits, frameLandDigits);
  $('#game-leaderboard').html(th);
  $('#game-leaderboard').css('display', '');
  // 回放统计图：逐帧刷新进度游标（见 replay-stats.js）。
  if (typeof refreshReplayStatsFrame == 'function') {
    refreshReplayStatsFrame();
  }
  // 迷雾对局的观战者：按排行榜维护「视角」选择 tabs（全图 + 各参赛玩家）。
  refreshSpectateViewTabs(data.leaderboard);
  $('#turn-counter').html('回合 ' + Math.floor(data.turn / 2) + (data.turn % 2 == 1 ? '.' : ''));
  $('#turn-counter').css('display', '');
  if ((is_replay || !match_multi_line) && data.turn >= 26 && data.turn <= 50) {
    $('#map').addClass('burst');
    $('#map').css('--burst-alpha', ((0.7 * (51 - data.turn)) / 25).toFixed(3));
  } else {
    $('#map').removeClass('burst');
  }
  if (is_replay) return;
  var replayBtn = $($('#status-alert').children()[0].children[6]);
  if (!data.game_end) {
    replayBtn.css('display', 'none');
  }
  var wasParticipant = player > 0;
  if (typeof data.kills[client_id] != 'undefined') {
    player = 0;
    clearAllRoutes();
    var killerName = String(data.kills[client_id] || '');
    var killerCode = killerName.trim();
    var lostText = '';
    if (killerCode == '挂机') {
      lostText = '<span>你已挂机。</span>';
    } else if (killerCode == '系统' || killerCode == '投降') {
      lostText = '<span>你已投降。</span>';
    } else {
      // 击败者名：统一用户名组件（rating 颜色 + 点击跳主页）。
      lostText = '<span>你被 ' + usernameLinkHtml(killerName) + ' 击败了。</span>';
      usernameEnsureColors([killerName]);
    }
    $($('#status-alert').children()[0].children[0]).html('游戏结束');
    $($('#status-alert').children()[0].children[1]).html(lostText);
    $($('#status-alert').children()[0].children[1]).css('display', '');
    $($('#status-alert').children()[0].children[2]).css('display', 'none');
    // 战败后转为观战：原「返回房间」按钮位显示「观战」，点击仅关闭弹窗、留在房间内继续观战。
    $($('#status-alert').children()[0].children[4]).html('观战');
    $($('#status-alert').children()[0].children[4]).css('display', '');
    $('#status-alert').css('display', '');
    hideSurrenderAlert();
    lost = true;
  }
  if (data.game_end) {
    renderUnratedReason('#match-unrated-reason', data.unrated_reason);
    player = 0;
    clearAllRoutes();
    if ($('#status-alert').css('display') == 'none') {
      if (!wasParticipant) {
        $($('#status-alert').children()[0].children[0]).html('本局已结束');
        $($('#status-alert').children()[0].children[1]).css('display', 'none');
      } else if (lost) {
        $($('#status-alert').children()[0].children[0]).html('本局已结束');
      } else {
        $($('#status-alert').children()[0].children[0]).html('你赢了');
        $($('#status-alert').children()[0].children[1]).html('<span>本局已结束。</span>');
        $($('#status-alert').children()[0].children[1]).css('display', '');
      }
    }
    $('#status-alert').css('display', '');
    hideSurrenderAlert();
    $($('#status-alert').children()[0].children[2]).css('display', 'none');
    // 游戏彻底结束后统一显示「返回房间」（覆盖战败时显示的「观战」——终局后已无可观战内容）。
    $($('#status-alert').children()[0].children[4]).html('返回房间');
    $($('#status-alert').children()[0].children[4]).css('display', '');
    replayBtn.css('display', replay_id ? '' : 'none');
  }
  refreshSpectateMode();
}
