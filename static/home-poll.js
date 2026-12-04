(function () {
  var card;
  var editor;
  var poll = null;
  var admin = false;
  var busy = false;
  var refreshQueued = false;
  var refreshId = 0;
  var boundaryTimer;
  var selected = null;

  function localInput(value) {
    var date = new Date(value);
    return new Date(value - date.getTimezoneOffset() * 60000).toISOString().slice(0, 23);
  }

  async function request(path, payload) {
    var options = { cache: 'no-store' };
    if (payload !== undefined) {
      options.method = 'POST';
      options.headers = { 'Content-Type': 'application/json' };
      options.body = JSON.stringify(payload);
    }
    var response = await fetch(path, options);
    var data = await response.json();
    if (!response.ok) throw new Error(data.error || '投票请求失败。');
    return data.poll;
  }

  function render() {
    clearTimeout(boundaryTimer);
    $('#poll-loading').prop('hidden', true);
    $('#poll-empty').prop('hidden', !!poll);
    $('#poll-summary').prop('hidden', !poll);
    $('#poll-admin').prop('hidden', !admin);
    $('#poll-reset').prop('hidden', !poll).prop('disabled', busy);
    $('#poll-edit')
      .text(poll ? '编辑' : '创建投票')
      .prop('disabled', busy);
    if (!poll) return;
    var $options = $('#poll-options').empty();
    var open = poll.status === 'open' && !poll.hasVoted;
    $('#poll-vote')
      .prop('hidden', !open)
      .prop('disabled', busy || !selected);
    $options.prop('disabled', busy);
    $('#poll-question').text(poll.question);
    var statuses = { scheduled: '尚未开始', open: '进行中', ended: '已结束' };
    var status = statuses[poll.status] + ' · 共 ' + poll.totalVotes + ' 票';
    if (poll.hasVoted) {
      status += poll.options.some(function (option) {
        return option.id === poll.selectedOptionId;
      })
        ? ' · 已投票'
        : ' · 已投票（原选项已移除）';
    }
    $('#poll-meta').text(
      status +
        '\n' +
        new Date(poll.startsAt).toLocaleString() +
        ' 至 ' +
        new Date(poll.endsAt).toLocaleString(),
    );
    poll.options.forEach(function (option) {
      var $row = $(open ? '<label>' : '<div>')
        .addClass('poll-option')
        .appendTo($options);
      if (open) {
        $('<input type="radio" name="poll-choice">')
          .val(option.id)
          .prop('checked', option.id === selected)
          .on('change', function () {
            selected = option.id;
            $('#poll-vote').prop('disabled', false);
          })
          .appendTo($row);
      }
      $('<span class="poll-option-text">').text(option.text).appendTo($row);
      var percent = poll.totalVotes ? Math.round((option.votes / poll.totalVotes) * 100) : 0;
      var $count = $('<span class="poll-count">')
        .text(option.votes + ' 票（' + percent + '%）')
        .appendTo($row);
      if (option.id === poll.selectedOptionId)
        $('<span class="poll-chosen">').text('我的选择').appendTo($count);
    });
    if (poll.status !== 'ended') {
      var remaining = (poll.status === 'scheduled' ? poll.startsAt : poll.endsAt) - poll.serverTime;
      boundaryTimer = setTimeout(refresh, Math.min(remaining + 100, 2147483647));
    }
  }

  async function refresh() {
    if (!card) return;
    if (busy) {
      refreshQueued = true;
      return;
    }
    var id = ++refreshId;
    try {
      var result = await request('/api/poll');
      if (id !== refreshId) return;
      poll = result;
      if (
        !poll ||
        !poll.options.some(function (option) {
          return option.id === selected;
        })
      )
        selected = null;
      $('#poll-error').empty();
      render();
    } catch (error) {
      if (id === refreshId) {
        $('#poll-loading').prop('hidden', true);
        $('#poll-error').text(error.message);
      }
    }
  }

  function updateEditorButtons() {
    var $rows = $('#poll-edit-options .poll-edit-row');
    $rows.each(function (index) {
      $(this)
        .find('input')
        .attr('aria-label', '选项 ' + (index + 1));
      $(this)
        .find('.poll-move-up')
        .prop('disabled', index === 0);
      $(this)
        .find('.poll-move-down')
        .prop('disabled', index === $rows.length - 1);
    });
    $rows.find('.poll-remove').prop('disabled', $rows.length <= 2);
    $('#poll-add-option').prop('disabled', $rows.length >= 10);
  }

  function addOption(option) {
    var $row = $('<div class="poll-edit-row">').data('optionId', option.id).appendTo('#poll-edit-options');
    $('<input type="text" maxlength="100" required>').val(option.text).appendTo($row);
    $(
      '<button class="btn btn-ghost btn-sm poll-move-up" type="button" aria-label="上移" title="上移">↑</button>',
    )
      .on('click', function () {
        $row.insertBefore($row.prev());
        updateEditorButtons();
      })
      .appendTo($row);
    $(
      '<button class="btn btn-ghost btn-sm poll-move-down" type="button" aria-label="下移" title="下移">↓</button>',
    )
      .on('click', function () {
        $row.insertAfter($row.next());
        updateEditorButtons();
      })
      .appendTo($row);
    $(
      '<button class="btn btn-ghost btn-sm poll-remove" type="button" aria-label="删除选项" title="删除选项">×</button>',
    )
      .on('click', function () {
        $row.remove();
        updateEditorButtons();
      })
      .appendTo($row);
    updateEditorButtons();
  }

  async function write(path, payload) {
    if (busy) return;
    busy = true;
    ++refreshId;
    var editing = editor?.open;
    var surface = editing ? editor : card;
    var $error = $(editing ? '#poll-editor-error' : '#poll-error').empty();
    var saved = false;
    surface.setAttribute('aria-busy', 'true');
    if (editing) $('#poll-edit-form :input').prop('disabled', true);
    render();
    try {
      poll = await request(path, payload);
      selected = null;
      saved = true;
    } catch (error) {
      $error.text(error.message);
    } finally {
      busy = false;
      surface.removeAttribute('aria-busy');
      if (editing) {
        $('#poll-edit-form :input').prop('disabled', false);
        updateEditorButtons();
      }
      render();
      if (editing && saved) editor.close();
      if (refreshQueued) {
        refreshQueued = false;
        void refresh();
      }
    }
  }

  function init(isAdmin) {
    card = document.getElementById('poll-card');
    admin = isAdmin;
    card.hidden = false;
    $('#poll-vote-form').on('submit', function (event) {
      event.preventDefault();
      if (selected && poll?.status === 'open' && !poll.hasVoted)
        void write('/api/poll/vote', { optionId: selected });
    });
    void refresh();
    if (!admin) return;
    editor = document.getElementById('poll-editor');
    $(editor).on('cancel', function (event) {
      if (busy) event.preventDefault();
    });
    $('#poll-edit').on('click', function () {
      $('#poll-editor-title').text(poll ? '编辑社区投票' : '创建社区投票');
      $('#poll-editor-error').empty();
      $('#poll-edit-question').val(poll?.question ?? '');
      $('#poll-start').val(localInput(poll?.startsAt ?? Date.now()));
      $('#poll-end').val(localInput(poll?.endsAt ?? Date.now() + 7 * 86400000));
      $('#poll-edit-options').empty();
      (poll?.options ?? [{ text: '' }, { text: '' }]).forEach(addOption);
      editor.showModal();
    });
    $('#poll-cancel').on('click', function () {
      editor.close();
    });
    $('#poll-add-option').on('click', function () {
      addOption({ text: '' });
    });
    $('#poll-edit-form').on('submit', function (event) {
      event.preventDefault();
      var options = $('#poll-edit-options .poll-edit-row')
        .map(function () {
          return { id: $(this).data('optionId'), text: $(this).find('input').val() };
        })
        .get();
      void write('/api/admin/poll', {
        question: $('#poll-edit-question').val(),
        options: options,
        startsAt: new Date($('#poll-start').val()).getTime(),
        endsAt: new Date($('#poll-end').val()).getTime(),
      });
    });
    $('#poll-reset').on('click', function () {
      if (!busy && confirm('确定清空所有票数和投票记录？有效期内的用户将可重新投票。')) {
        void write('/api/admin/poll/reset', { confirmed: true });
      }
    });
  }

  window.rokaHomePoll = { init: init, refresh: refresh };
})();
