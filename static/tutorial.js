(() => {
  const get = (id) => document.getElementById(id);
  const board = get('map');
  const viewport = get('tutorial-viewport');
  const { TutorialSandbox, ROWS, COLS, setups, BURST_START_TURN, BURST_END_TURN } =
    window.RokaTutorialEngine ?? {};
  const directions = { up: [-1, 0, '↑'], down: [1, 0, '↓'], left: [0, -1, '←'], right: [0, 1, '→'] };
  const moveKeys = { w: 'up', s: 'down', a: 'left', d: 'right' };
  const modes = ['智能分兵', '半兵', '全冲'];
  const indexOf = (row, col) => row * COLS + col;
  const at = (frame, row, col) => frame.grid_type[indexOf(row, col)];
  const ownership = (code) => (code < 200 ? code % 50 : 0);
  const inBounds = (row, col) => row >= 0 && row < ROWS && col >= 0 && col < COLS;
  const same = (left, right) => left[0] === right[0] && left[1] === right[1];
  const march = (x, y, dx, dy, mode = 2) => ({ kind: 'm', x, y, dx, dy, mode });
  const chapters = [
    {
      id: 'camera',
      title: '镜头与光标',
      description: '拖动和缩放地图，再选中红方主城，把光标移到上方山脉。',
      hint: '滚轮或 ＋/− 缩放。点击格子选中，方向键或屏幕方向按钮移动光标。山脉可停光标，但不能推兵进入。',
      targets: [
        [3, 1],
        [2, 1],
      ],
      goals: [
        ['平移地图', 'pan'],
        ['缩放地图', 'zoom'],
        ['选主城后把光标移到山脉', 'cursor'],
      ],
    },
    {
      id: 'orders',
      title: '推兵与待发队列',
      description: '从主城向右排队。看清箭头、撤回和清空，再用三种模式各结算一次。',
      hint: '连按两次 D 后按 E 撤回队尾，再按 Q 清空余下订单。用空格重新选主城，D 后结算。再试 Z、D 并结算，最后 Shift+D 并结算。手机可先切到推兵模式，再用方向按钮和分兵选择。',
      targets: [
        [3, 1],
        [3, 2],
        [3, 3],
        [3, 4],
      ],
      goals: [
        ['E 撤回队尾', 'undo'],
        ['Q 清空队列', 'clear'],
        ['全冲实际占地', 'push2'],
        ['半兵实际出队', 'push1'],
        ['智能分兵实际出队', 'push0'],
      ],
    },
    {
      id: 'groups',
      title: '多线、多选与编队',
      description: '练习扩选和全选，再用空格选中两座主城。保存并调用编队，同向发出两条订单。',
      hint: 'Shift+点第二座主城或 Shift+方向可扩选。Ctrl/Command+A 选中正常己方格。空格选中全部主城后，用 Ctrl/Command+1 保存，按 1 调用，再按 D 结算。Alt/Option 加数字访问 10–19。',
      targets: [
        [3, 1],
        [5, 1],
      ],
      goals: [
        ['扩选两个格子', 'extend'],
        ['全选可操控格', 'all'],
        ['选择两座主城', 'crowns'],
        ['保存并调用编队', 'group'],
        ['一次 Tick 并行结算两条订单', 'parallel'],
      ],
    },
    {
      id: 'intercept',
      title: '两路协同截击',
      description: '从桥北和桥南各发一支部队，在同一 Tick 夺桥。观察西侧绿方领土失去补给。',
      hint: '用鼠标分别选中两格红方前锋。北侧按 S，南侧按 W。都入队后再结算。首支部队削弱守军，第二支夺桥；同一玩家的可执行订单仍按入队序结算。',
      targets: [
        [2, 5],
        [3, 5],
        [4, 5],
        [3, 4],
      ],
      goals: [['同一 Tick 从两侧夺桥，并让西侧领地断链', 'cut']],
    },
    {
      id: 'build',
      title: '建设与发育',
      description: '在两块高兵力格分别练习 X 后 C、直接 C。用前线 20 兵试一次 X，观察执行校验。',
      hint: 'X 建指挥所、C 升主城各花 50。普通格按 C 连排两步，共需 100；单线每 Tick 最多成功一步，多线可同 Tick 建升。升级后防守兵力会少 100，每 Tick 增加一座主城的产兵。沼泽不产兵也不能建造。最后推进到爆发期，看普通格也开始产兵。',
      targets: [
        [3, 2],
        [3, 3],
        [3, 4],
      ],
      goals: [
        ['用 X 后 C 建成左侧主城', 'upgrade'],
        ['用一次 C 连排建升，建成右侧主城', 'chain'],
        ['观察兵力不足的建造被丢弃', 'dropped'],
        ['观察单线爆发期的普通格产兵', 'burst'],
      ],
    },
    {
      id: 'supply',
      title: '断链、衰减与重连',
      description: '首次结算时，对手会夺走连通格。观察宽限，等待衰减，再夺回连接。',
      hint: '右侧两块红地会减半，南侧仍有指挥所锚点。先观察断链，再等到第 11 Tick。随后从桥西 60 兵格按 D 夺回连接。恢复时当前兵力大于 1 且孤军期间未接兵的格子翻倍。',
      targets: [
        [3, 2],
        [3, 3],
        [3, 4],
        [5, 6],
      ],
      goals: [
        ['目睹断链进入 10 Tick 宽限', 'grace'],
        ['目睹第 11 Tick 开始衰减', 'decay'],
        ['夺回连接，恢复补给', 'reconnect'],
      ],
    },
    {
      id: 'fog',
      title: '迷雾与队伍视野',
      description:
        '红方主城提供 5×5 视野，前方普通格提供 3×3，右上蓝方队友也提供视野。结算后看前方指挥所怎样留下记忆。',
      hint: '逐步结算到 Tick 3。正常迷雾下，观察断线后的灰化建筑和重连后重新侦察到的建筑。用时间滑块回看；已探索模式开局即显示山脉与沼泽，全部可视可对照视野之外发生了什么。',
      targets: [
        [3, 0],
        [3, 4],
        [3, 5],
        [0, 10],
      ],
      goals: [
        ['在正常迷雾中看到灰化建筑记忆和重侦更新', 'memory'],
        ['比较三种迷雾', 'modes'],
        ['切换到蓝方队友，核对共享视野', 'team'],
        ['回看一帧历史', 'history'],
      ],
    },
    {
      id: 'campaign',
      title: '实战考核',
      description: '扩张、建设、截断桥西补给，再攻下对手最后一座主城。保护自己的主城。',
      hint: '第 3 Tick 南侧对手会向你的主城发兵。可以先用西侧 80 兵建立指挥所，再用两路 12 兵截桥。主城兵力可沿中路增援；进攻兵力必须严格大于守军。火力不足时可重玩。',
      targets: [
        [3, 2],
        [3, 3],
        [3, 5],
        [3, 9],
      ],
      goals: [
        ['占领西侧中立格', 'expand'],
        ['成功建造指挥所', 'fortify'],
        ['截断桥西领土', 'sever'],
        ['占领敌方最后主城', 'victory'],
      ],
    },
    {
      id: 'free',
      title: '自由沙盒',
      description: '继续试验多线队列、围攻与建设，或去大厅找房间、读文字规则和看公开回放。',
      hint: '同向多选、分不同方向入队、连续建造都可以自由尝试。要恢复初始棋盘，点重玩。',
      targets: [],
      goals: [],
    },
  ];

  const action = (name) => document.querySelector(`[data-action="${name}"]`);
  const fogControls = get('tutorial-fog-controls');
  const groupTools = get('tutorial-group-tools');
  const historyInput = get('tutorial-history');
  let state;
  let generation = 0;

  function camera() {
    const { pan, zoom } = state;
    board.style.transform = `translate(calc(-50% + ${pan[0]}px), calc(-50% + ${pan[1]}px)) scale(${zoom})`;
  }

  function zoom(delta) {
    const next = Math.max(0.7, Math.min(2, state.zoom + delta));
    if (next !== state.zoom) state.flags.add('zoom');
    state.zoom = next;
    camera();
    renderLesson();
  }

  function archive() {
    const normal = state.sandbox.frame('normal', 1);
    state.history.push({
      normal: [normal, state.sandbox.frame('normal', 2)],
      explored: [state.sandbox.frame('explored', 1), state.sandbox.frame('explored', 2)],
      visible: [state.sandbox.frame('visible')],
    });
    state.historyIndex = state.history.length - 1;
  }

  function frame() {
    if (state.chapter.id !== 'fog') return state.sandbox.frame();
    return state.history[state.historyIndex][state.mode][
      state.mode === 'visible' || state.observer !== 2 ? 0 : 1
    ];
  }

  function queueText(op) {
    if (op.kind !== 'm') return `${op.kind === 'b' ? '建' : '升'} (${op.x + 1},${op.y + 1})`;
    return `${modes[op.mode]} (${op.x + 1},${op.y + 1})→(${op.dx + 1},${op.dy + 1})`;
  }

  function renderBoard() {
    const view = frame();
    if (state.chapter.id === 'fog' && state.mode === 'normal' && state.observer !== 2) {
      const target = indexOf(3, 5);
      if (view.fog[target] === 1 && view.grid_type[target] === 52) state.remembered = true;
      if (view.fog[target] === 0 && view.grid_type[target] === 102) state.rescouted = true;
      if (state.remembered && state.rescouted) state.flags.add('memory');
    }
    const queue = state.sandbox.queue();
    const current = state.selection[0];
    const body = document.createElement('tbody');
    for (let row = 0; row < ROWS; row++) {
      const line = body.insertRow();
      for (let col = 0; col < COLS; col++) {
        const cell = line.insertCell();
        const index = indexOf(row, col);
        const code = view.grid_type[index];
        const fog = view.fog?.[index] ?? 0;
        const owner = fog ? view.fog_color?.[index] : ownership(code);
        const terrain =
          code === 201
            ? 'mountain'
            : code === 204 || (code >= 150 && code < 200)
              ? 'swamp'
              : code >= 100 && code < 150
                ? 'general'
                : code >= 50 && code < 100
                  ? 'city'
                  : 'empty';
        cell.dataset.cell = `${row},${col}`;
        cell.className = terrain;
        if (owner) cell.classList.add(`c${owner}`);
        if (fog === 1) cell.classList.add('fog', 'fog-memory');
        if (fog === 2) cell.classList.add('fog-unexplored');
        if (view.isolated[index])
          cell.classList.add('tutorial-isolated', `tutorial-isolated-${view.isolated[index]}`);
        if (state.chapter.targets.some((point) => same(point, [row, col])))
          cell.classList.add('tutorial-target');
        if (current && same(current, [row, col])) cell.classList.add('tutorial-cursor');
        else if (state.selection.some((point) => same(point, [row, col])))
          cell.classList.add('selected-secondary');
        if (current && same(current, [row, col]) && controllable(view, row, col))
          cell.classList.add('tutorial-owned');
        if (!fog && (view.army_cnt[index] || owner)) cell.textContent = view.army_cnt[index];
        cell.title =
          fog === 2
            ? '未探索'
            : fog === 1
              ? `视野外 · ${terrain === 'city' ? '最后所见指挥所' : terrain === 'general' ? '最后所见主城' : '已探索'}`
              : view.isolated[index] === 1
                ? '孤军 · 宽限'
                : view.isolated[index] === 2
                  ? '孤军 · 衰减'
                  : '';
        const markers = queue
          .filter((op) => op.x === row && op.y === col)
          .map((op) => {
            if (op.kind !== 'm') return op.kind === 'b' ? '建' : '升';
            return Object.values(directions).find(
              ([dy, dx]) => row + dy === op.dx && col + dx === op.dy,
            )?.[2];
          });
        if (markers.length) appendMarker(cell, 'tutorial-marker', markers.join(''));
        const groups = [...state.groups].filter(([, points]) =>
          points.some((point) => same(point, [row, col])),
        );
        if (groups.length)
          appendMarker(cell, 'control-group-label', groups.map(([number]) => number).join('·'));
      }
    }
    const table = document.createElement('table');
    table.setAttribute('aria-label', '训练地图');
    table.append(body);
    board.replaceChildren(table);
    get('tutorial-turn').textContent = `Tick ${view.turn}`;
    get('tutorial-pending').textContent = queue.length
      ? `待发 ${queue.length} · ${queue.map(queueText).join(' / ')}`
      : '待发 0 条';
    get('tutorial-settled').textContent = state.settled;
  }

  function appendMarker(cell, className, text) {
    const marker = document.createElement('span');
    marker.className = className;
    marker.textContent = text;
    cell.append(marker);
  }

  function renderLesson() {
    const { chapter, flags } = state;
    const complete = !state.failed && chapter.goals.every(([, goal]) => flags.has(goal));
    get('tutorial-progress').textContent = `${state.chapterIndex + 1} / ${chapters.length}`;
    get('tutorial-title').textContent = chapter.title;
    const turn = frame().turn;
    const burst = !state.multiLine && turn >= BURST_START_TURN && turn <= BURST_END_TURN;
    get('tutorial-match-mode').textContent = state.multiLine ? '多线争锋' : burst ? '单线 · 爆发期' : '单线';
    board.classList.toggle('burst', burst);
    get('tutorial-description').textContent = chapter.description;
    get('tutorial-hint').textContent = chapter.hint;
    get('tutorial-status').textContent =
      state.failed || (complete && chapter.goals.length ? '本关完成' : state.message);
    get('tutorial-objectives').replaceChildren(
      ...chapter.goals.map(([text, goal]) => {
        const item = document.createElement('li');
        item.classList.toggle('done', flags.has(goal));
        item.textContent = `${flags.has(goal) ? '✓' : '○'} ${text}`;
        return item;
      }),
    );
    action('previous').disabled = state.chapterIndex === 0;
    action('reset').disabled = false;
    action('next').disabled = !complete || state.chapterIndex === chapters.length - 1;
    action('tick').disabled = state.ended || (chapter.id === 'fog' && state.history.length >= 4);
    action('advance').hidden = chapter.id !== 'supply' && chapter.id !== 'build';
    action('advance').textContent =
      chapter.id === 'build' ? `推进到 Tick ${BURST_START_TURN}` : '推进到 Tick 11';
    action('advance').disabled =
      chapter.id === 'build' ? turn >= BURST_START_TURN : !flags.has('grace') || turn >= 11;
    fogControls.hidden = chapter.id !== 'fog';
    groupTools.hidden = !state.multiLine;
    for (const name of ['extend', 'all']) action(name).disabled = !state.multiLine;
    for (const name of ['input', 'split', 'crowns', 'build', 'upgrade', 'undo', 'clear']) {
      action(name).disabled = chapter.id === 'fog' || state.ended;
    }
    action('split').textContent = `推兵 · ${modes[state.touchMode ?? (state.half ? 1 : 2)]}`;
    action('input').textContent = state.touchPush ? '推兵模式' : '光标模式';
    action('input').setAttribute('aria-pressed', state.touchPush);
    action('extend').setAttribute('aria-pressed', state.touchExtend);
    if (chapter.id === 'fog') {
      historyInput.max = state.history.length - 1;
      historyInput.value = state.historyIndex;
    }
  }

  function render() {
    renderBoard();
    renderLesson();
  }

  async function enter(chapterIndex) {
    const chapter = chapters[chapterIndex];
    if (!chapter) return;
    const request = ++generation;
    try {
      const sandbox = await TutorialSandbox.create(chapter.id);
      if (request !== generation) return;
      state = {
        chapter,
        chapterIndex,
        sandbox,
        multiLine: Boolean(setups[chapter.id].multiLine),
        selection: [],
        groups: new Map(),
        flags: new Set(),
        half: false,
        pan: [0, 0],
        zoom: 1,
        touchPush: false,
        touchExtend: false,
        touchMode: null,
        gesture: null,
        message: '',
        settled: '',
        ended: false,
        failed: '',
        history: [],
        historyIndex: 0,
        mode: 'normal',
        observer: 1,
        observedModes: new Set(['normal']),
        remembered: false,
        rescouted: false,
        directChain: null,
        leftBuilt: false,
      };
      get('tutorial-fog').value = 'normal';
      get('tutorial-observer').value = '1';
      get('tutorial-group').value = '0';
      if (chapter.id === 'fog') archive();
      camera();
      render();
    } catch (error) {
      get('tutorial-title').textContent = '沙盘加载失败';
      get('tutorial-status').textContent = error.message;
    }
  }

  function controllable(view, row, col) {
    const index = indexOf(row, col);
    return !view.fog?.[index] && !view.isolated[index] && ownership(at(view, row, col)) === 1;
  }

  function extendSelection(point, prepend = false) {
    const previous = state.selection.filter((other) => !same(point, other));
    state.selection = prepend ? [point, ...previous] : [...previous, point];
    if (state.selection.length > 1) state.flags.add('extend');
  }

  function select(point, extend) {
    if (state.chapter.id === 'fog' || state.ended) return;
    if (!point) {
      state.selection = [];
      state.half = false;
    } else if (extend && state.multiLine) {
      if (!state.selection.some((other) => same(point, other))) extendSelection(point);
    } else {
      state.selection = ownership(at(frame(), ...point)) === 1 ? [point] : [];
    }
    render();
  }

  function moveCursor(direction, extend) {
    const origin = state.selection[0];
    if (!origin) return;
    const [rowDelta, colDelta] = directions[direction];
    const point = [origin[0] + rowDelta, origin[1] + colDelta];
    if (!inBounds(...point)) return;
    if (same(origin, [3, 1]) && same(point, [2, 1])) state.flags.add('cursor');
    if (extend && state.multiLine) extendSelection(point, true);
    else state.selection = [point];
    render();
  }

  function push(direction, smart = false, touch = false) {
    const view = frame();
    const [rowDelta, colDelta] = directions[direction];
    const pending = state.sandbox.queue();
    const multiple = state.multiLine && state.selection.length > 1;
    const mode = smart ? 0 : touch && state.touchMode !== null ? state.touchMode : state.half ? 1 : 2;
    let queued = false;
    const positions = [];
    for (const [row, col] of multiple ? state.selection : state.selection.slice(0, 1)) {
      const target = [row + rowDelta, col + colDelta];
      const blocked = !inBounds(...target) || at(view, ...target) === 201;
      const chained = multiple
        ? pending.some((op) => op.kind === 'm' && op.dx === row && op.dy === col)
        : pending.length > 0;
      if (
        !blocked &&
        at(view, row, col) !== 201 &&
        (chained || (controllable(view, row, col) && view.army_cnt[indexOf(row, col)] > 1))
      ) {
        state.sandbox.enqueue(march(row, col, ...target, mode));
        queued = true;
      }
      const next = blocked ? [row, col] : target;
      if (!positions.some((point) => same(point, next))) positions.push(next);
    }
    if (queued && !smart) state.half = false;
    state.selection = positions;
    render();
  }

  function build(upgrade) {
    if (!state.selection.length) return;
    const [row, col] = state.selection[0];
    const code = at(frame(), row, col);
    if (code === 201 || code === 204 || (code >= 150 && code < 200)) return;
    if ((!upgrade && code >= 50 && code !== 200) || (upgrade && code >= 100 && code !== 200)) return;
    if (!upgrade || code !== 51) state.sandbox.enqueue({ kind: 'b', x: row, y: col });
    if (upgrade) state.sandbox.enqueue({ kind: 'c', x: row, y: col });
    if (upgrade && same([row, col], [3, 3]) && code === 1) {
      state.directChain = state.sandbox
        .queue()
        .slice(-2)
        .map((op) => op.seq);
    }
    render();
  }

  function editQueue(clear) {
    const queue = state.sandbox.queue();
    if (!queue.length) return;
    if (!clear) {
      const last = queue.at(-1);
      if (last.kind === 'm' && state.selection[0] && same(state.selection[0], [last.dx, last.dy])) {
        state.selection = [
          [last.x, last.y],
          ...state.selection.slice(1).filter((point) => !same(point, [last.x, last.y])),
        ];
      }
    }
    state.sandbox.editQueue(clear);
    state.flags.add(clear ? 'clear' : 'undo');
    render();
  }

  function selectOwn(crowns) {
    const view = frame();
    const points = [];
    view.grid_type.forEach((code, index) => {
      const row = Math.floor(index / COLS);
      const col = index % COLS;
      if (crowns ? code === 101 : controllable(view, row, col)) points.push([row, col]);
    });
    const cursor = state.selection[0];
    if (crowns && !state.multiLine) {
      const center = cursor ?? [(ROWS - 1) / 2, (COLS - 1) / 2];
      const distance = ([row, col]) => Math.abs(row - center[0]) + Math.abs(col - center[1]);
      points.sort((left, right) => distance(left) - distance(right));
      state.selection = points.slice(0, 1);
    } else {
      if (!crowns && cursor) {
        const primary = points.findIndex((point) => same(point, cursor));
        if (primary > 0) points.unshift(...points.splice(primary, 1));
      }
      state.selection = points;
    }
    if (state.selection.length) state.flags.add(crowns ? 'crowns' : 'all');
    render();
  }

  function useGroup(number, save) {
    if (save && state.selection.length)
      state.groups.set(number, state.multiLine ? [...state.selection] : state.selection.slice(0, 1));
    if (!save && state.groups.has(number)) {
      state.selection = [...state.groups.get(number)];
      if (state.selection.length > 1) state.flags.add('group');
    }
    render();
  }

  function scriptedOrders(turn) {
    const { id } = state.chapter;
    if (id === 'supply' && turn === 1) state.sandbox.enqueue(march(2, 3, 3, 3), '2');
    if (id === 'campaign' && turn === 3) state.sandbox.enqueue(march(4, 1, 3, 1), '2');
    if (id === 'fog') {
      if (turn === 1) state.sandbox.enqueue(march(2, 2, 3, 2), '2');
      if (turn === 2) state.sandbox.enqueue({ kind: 'c', x: 3, y: 5 }, '2');
      if (turn === 3) state.sandbox.enqueue(march(3, 1, 3, 2));
    }
  }

  function tick(count = 1) {
    if (state.ended) return;
    for (let step = 0; step < count; step++) {
      const before = state.sandbox.frame();
      if (state.chapter.id === 'fog' && before.turn >= 3) break;
      scriptedOrders(before.turn + 1);
      const pending = state.sandbox.queue();
      const result = state.sandbox.step();
      const after = state.sandbox.frame();
      const { flags } = state;
      const front = indexOf(3, 4);
      if (
        state.chapter.id === 'build' &&
        after.turn === BURST_START_TURN &&
        before.grid_type[front] === 1 &&
        !before.isolated[front] &&
        after.grid_type[front] === 1 &&
        after.army_cnt[front] === before.army_cnt[front] + 1
      ) {
        flags.add('burst');
      }
      const dropped = result.removedSeq.filter((seq) => !result.executed.some((op) => op.seq === seq));
      state.settled = `Tick ${result.turn} · 已执行 ${result.executed.length} 条`;
      if (result.executed.length) state.settled += ` · ${result.executed.map(queueText).join(' / ')}`;
      if (dropped.length) state.settled += ` · 丢弃 ${dropped.map((seq) => `#${seq}`).join('、')}`;
      if (state.chapter.id === 'fog') {
        archive();
        state.settled = `观察时间已推进到 Tick ${after.turn}`;
      }
      if (result.executed.length >= 2 && result.executed.every((op) => op.kind === 'm'))
        flags.add('parallel');
      for (const op of result.executed) {
        if (
          op.kind === 'm' &&
          (op.mode !== 2 ||
            (ownership(at(before, op.dx, op.dy)) === 0 && ownership(at(after, op.dx, op.dy)) === 1))
        )
          flags.add(`push${op.mode}`);
        if (op.kind === 'b') {
          flags.add('fortify');
          if (op.x === 3 && op.y === 2) state.leftBuilt = true;
        }
        if (op.kind === 'c' && op.x === 3 && op.y === 2 && state.leftBuilt) flags.add('upgrade');
        if (op.kind === 'c' && state.directChain?.[1] === op.seq) flags.add('chain');
      }
      if (pending.some((op) => op.kind === 'b' && op.x === 3 && op.y === 4 && dropped.includes(op.seq)))
        flags.add('dropped');
      if (ownership(at(after, 3, 5)) === 1 && after.isolated[indexOf(3, 4)] > 0) {
        flags.add('sever');
        if (result.executed.filter((op) => op.kind === 'm' && op.dx === 3 && op.dy === 5).length >= 2)
          flags.add('cut');
      }
      if (ownership(at(after, 3, 3)) === 1) flags.add('expand');
      const isolation = after.isolated[indexOf(3, 4)];
      if (isolation === 1) flags.add('grace');
      if (isolation === 2) flags.add('decay');
      if (
        flags.has('decay') &&
        !isolation &&
        ownership(at(after, 3, 4)) === 1 &&
        ownership(at(after, 3, 3)) === 1
      )
        flags.add('reconnect');
      if (result.gameEnd && state.chapter.id !== 'fog') {
        state.ended = true;
        if (ownership(at(after, 3, 9)) === 1) flags.add('victory');
        if (state.chapter.id === 'campaign' && !state.chapter.goals.every(([, goal]) => flags.has(goal))) {
          state.failed = flags.has('victory')
            ? '已攻下主城，但仍有考核目标未完成。重玩后再试。'
            : '你的最后一座主城失守。重玩可重新布置。';
        } else if (state.chapter.id === 'free') state.message = '沙盘已终局。重玩可开启新一局。';
        break;
      }
    }
    render();
  }

  function changeMode() {
    state.mode = get('tutorial-fog').value;
    state.observedModes.add(state.mode);
    if (state.observedModes.size === 3) state.flags.add('modes');
    render();
  }

  function keydown(event) {
    if (
      !state ||
      state.ended ||
      state.chapter.id === 'fog' ||
      event.defaultPrevented ||
      event.isComposing ||
      event.target.closest('input, select, textarea, [contenteditable]')
    )
      return;
    const key = event.key.toLowerCase();
    if (key === ' ' && event.target.closest('button, a, summary')) return;
    const mac = /^mac/i.test(navigator.userAgentData?.platform || navigator.platform);
    const primary = mac ? event.metaKey : event.ctrlKey;
    const other = mac ? event.ctrlKey : event.metaKey;
    const digit = /^[0-9]$/.test(key) ? key : /^Digit[0-9]$/.test(event.code) ? event.code.slice(-1) : null;
    if (digit !== null && !event.shiftKey && !other) {
      event.preventDefault();
      useGroup(Number(digit) + (event.altKey ? 10 : 0), primary);
      return;
    }
    if (primary && !other && !event.altKey && !event.shiftKey && key === 'a' && state.multiLine) {
      event.preventDefault();
      selectOwn(false);
      return;
    }
    if (primary || other || event.altKey) return;
    const cursor = key.startsWith('arrow') ? key.slice(5) : '';
    if (Object.hasOwn(directions, cursor)) moveCursor(cursor, event.shiftKey);
    else if (Object.hasOwn(moveKeys, key)) push(moveKeys[key], event.shiftKey);
    else if (key === 'z') {
      state.half = !state.half;
      state.touchMode = null;
      renderLesson();
    } else if (key === ' ') selectOwn(true);
    else if (key === 'x' || key === 'c') build(key === 'c');
    else if (key === 'q' || key === 'e') editQueue(key === 'q');
    else return;
    event.preventDefault();
  }

  function dispatch(name) {
    if (!state) return;
    if (name === 'next' || name === 'previous' || name === 'reset') {
      void enter(state.chapterIndex + (name === 'next' ? 1 : name === 'previous' ? -1 : 0));
    } else if (name === 'zoom-in' || name === 'zoom-out') zoom(name === 'zoom-in' ? 0.15 : -0.15);
    else if (name === 'center') {
      state.pan = [0, 0];
      state.zoom = 1;
      camera();
    } else if (name === 'tick') tick();
    else if (name === 'advance') tick((state.chapter.id === 'build' ? BURST_START_TURN : 11) - frame().turn);
    else if (name === 'input') state.touchPush = !state.touchPush;
    else if (name === 'split') {
      state.touchPush = true;
      state.touchMode = ((state.touchMode ?? 2) + 1) % 3;
    } else if (name === 'extend') state.touchExtend = !state.touchExtend;
    else if (name === 'crowns' || name === 'all') selectOwn(name === 'crowns');
    else if (name === 'build' || name === 'upgrade') build(name === 'upgrade');
    else if (name === 'undo' || name === 'clear') editQueue(name === 'clear');
    else if (name === 'save-group' || name === 'load-group')
      useGroup(Number(get('tutorial-group').value), name === 'save-group');
    renderLesson();
  }

  function start() {
    if (!TutorialSandbox) {
      get('tutorial-title').textContent = '沙盘资源加载失败，请刷新重试';
      return;
    }
    document
      .querySelectorAll('[data-action]')
      .forEach((button) => button.addEventListener('click', () => dispatch(button.dataset.action)));
    document.querySelectorAll('[data-cursor]').forEach((button) =>
      button.addEventListener('click', () => {
        if (!state || state.ended || state.chapter.id === 'fog') return;
        if (state.touchPush) push(button.dataset.cursor, false, true);
        else moveCursor(button.dataset.cursor, state.touchExtend);
      }),
    );
    get('tutorial-fog').addEventListener('change', changeMode);
    get('tutorial-observer').addEventListener('change', (event) => {
      state.observer = Number(event.target.value);
      if (state.observer === 3 && state.mode !== 'visible') state.flags.add('team');
      render();
    });
    historyInput.addEventListener('input', () => {
      state.historyIndex = Number(historyInput.value);
      if (state.historyIndex < state.history.length - 1) state.flags.add('history');
      render();
    });
    viewport.addEventListener('pointerdown', (event) => {
      if (!state || state.gesture || event.button !== 0) return;
      const point = event.target.closest('td')?.dataset.cell.split(',').map(Number);
      state.gesture = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        pan: [...state.pan],
        point,
        moved: false,
      };
      viewport.setPointerCapture(event.pointerId);
    });
    viewport.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false });
    viewport.addEventListener('pointermove', (event) => {
      const gesture = state?.gesture;
      if (gesture?.id !== event.pointerId) return;
      const dx = event.clientX - gesture.x;
      const dy = event.clientY - gesture.y;
      if (Math.hypot(dx, dy) > 6) gesture.moved = true;
      if (!gesture.moved) return;
      state.pan = [gesture.pan[0] + dx, gesture.pan[1] + dy];
      camera();
      if (Math.hypot(dx, dy) >= 18 && !state.flags.has('pan')) {
        state.flags.add('pan');
        renderLesson();
      }
    });
    viewport.addEventListener('pointerup', (event) => {
      const gesture = state?.gesture;
      if (gesture?.id !== event.pointerId) return;
      state.gesture = null;
      if (viewport.hasPointerCapture(event.pointerId)) viewport.releasePointerCapture(event.pointerId);
      if (!gesture.moved) select(gesture.point, event.shiftKey || state.touchExtend);
    });
    viewport.addEventListener('lostpointercapture', (event) => {
      if (state?.gesture?.id === event.pointerId) state.gesture = null;
    });
    viewport.addEventListener(
      'wheel',
      (event) => {
        if (!state || !event.deltaY) return;
        event.preventDefault();
        zoom(event.deltaY < 0 ? 0.12 : -0.12);
      },
      { passive: false },
    );
    document.addEventListener('keydown', keydown);
    void enter(0);
  }

  start();
})();
