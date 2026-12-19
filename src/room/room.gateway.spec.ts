import { AppService } from '../app.service';
import { RoomController } from './room.controller';
import {
  RoomGateway,
  SOCKET_PING_INTERVAL_MS,
  SOCKET_PING_TIMEOUT_MS,
} from './room.gateway';
import * as Y from 'yjs';
import { socketMetrics } from '../socket-metrics';

const createRoom = (overrides: Record<string, unknown> = {}) =>
  ({
    id: 'room-1',
    teacher: 'teacher-1',
    students: [],
    studentCursorEnabled: true,
    studentSelectionEnabled: true,
    studentEditCodeEnabled: true,
    completed: false,
    language: 'py',
    ...overrides,
  }) as any;

const createClient = (id: string) =>
  ({
    id,
    conn: { transport: { name: 'websocket' }, readyState: 'closed' },
    join: jest.fn().mockResolvedValue(undefined),
    leave: jest.fn().mockResolvedValue(undefined),
    disconnect: jest.fn(),
    emit: jest.fn(),
    broadcast: {
      to: jest.fn(() => ({ emit: jest.fn() })),
    },
  }) as any;

const createGateway = (room = createRoom()) => {
  const roomService = {
    getRoom: jest.fn().mockResolvedValue(room),
    joinRoom: jest.fn(async (_roomId: string, telegramId: string) => ({
      ...room,
      students: [...room.students, telegramId],
    })),
    upsertRoomMember: jest.fn().mockResolvedValue(undefined),
    startPresence: jest.fn().mockResolvedValue(false),
    getRoomSnapshot: jest.fn().mockResolvedValue(null),
    saveRoomSnapshot: jest.fn().mockResolvedValue(undefined),
    saveCodeVersion: jest.fn().mockResolvedValue(undefined),
    listCodeVersions: jest.fn().mockResolvedValue({ versions: [], more: false }),
    readCodeVersion: jest.fn().mockResolvedValue('print(1)'),
    editRoom: jest.fn().mockResolvedValue(room),
    changeLanguage: jest.fn().mockResolvedValue({ ...room, language: 'js' }),
    completeRoom: jest.fn().mockResolvedValue({ success: true }),
  };

  const roomEmit = jest.fn();
  const to = jest.fn(() => ({ emit: roomEmit }));
  const sockets = new Map<string, ReturnType<typeof createClient>>();
  const gateway = new RoomGateway(roomService as any);
  gateway.server = { to, sockets: { sockets } } as any;

  return { gateway, roomService, roomEmit, to, sockets };
};

const memberUpdates = (roomEmit: jest.Mock) =>
  roomEmit.mock.calls
    .filter(([eventName]) => eventName === 'members-updated')
    .map(([, payload]) => payload);

describe('RoomGateway membership sync', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    socketMetrics.reset();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it('scopes version reads to the live member and lesson, including paged requests', async () => {
    const {gateway, roomService} = createGateway(createRoom({lessonKey:'task-A', lessonRevision: 3}));
    const client = createClient('joined');
    const identity = { roomId:'room-1', telegramId:'i1', lessonRevision:3 };
    await gateway.handleJoinRoom(identity, client);
    expect(await gateway.codeVersions(createClient('other'), identity)).toEqual({ok:false});
    expect(await gateway.codeVersions(client, {...identity, lessonRevision:2})).toEqual({ok:false});
    expect(await gateway.codeVersions(client, {...identity, id:'oops'})).toEqual({ok:false});
    expect(roomService.readCodeVersion).not.toHaveBeenCalled();
    expect(roomService.listCodeVersions).not.toHaveBeenCalled();
    expect(await gateway.codeVersions(client, {...identity, before:'77'})).toMatchObject({ok:true});
    expect(roomService.listCodeVersions).toHaveBeenCalledWith('room-1','task-A',77n);
    expect(await gateway.codeVersions(client, {...identity,id:'52'})).toEqual({ok:true, code:'print(1)'});
    expect(roomService.readCodeVersion).toHaveBeenCalledWith('room-1','task-A',52n);
    await gateway.handleDisconnect(client);
    expect(await gateway.codeVersions(client, identity)).toEqual({ok:false});
  });

  it('archives the shared document every 30 seconds and skips unchanged intervals', async () => {
    const {gateway, roomService} = createGateway();
    const client = createClient('joined');
    await gateway.handleJoinRoom({roomId:'room-1',telegramId:'i1'}, client);
    await jest.advanceTimersByTimeAsync(29_999);
    expect(roomService.saveCodeVersion).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(roomService.saveCodeVersion).toHaveBeenCalledWith('room-1',0,'free','py','');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(roomService.saveCodeVersion).toHaveBeenCalledTimes(1);
  });

  it('binds only the platform profile to a live, signed membership and revokes its avatar on disconnect', async () => {
    const { gateway, roomService, roomEmit, sockets, to } = createGateway();
    const client = createClient('s1');
    sockets.set(client.id, client);
    const auth = new AppService();
    jest.spyOn(auth as any, 'getRoomTokenSecret').mockReturnValue('test-only');
    const controller = new RoomController(roomService as any, auth, gateway);
    const request = (userId = 'i1', roomId = 'room-1') => ({
      headers: { authorization: 'Bearer test', 'x-room-token': auth.createRoomToken(roomId, userId) },
    }) as any;
    const body = { socketId: client.id, first_name: 'fake', position: 'fake title' };
    const source = 'https://bot.innoprog.ru/image/client/123';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({
      first_name: 'Иван', last_name: 'Иванов', avatar_url: source, phone: 'secret',
    })).mockResolvedValueOnce(new Response('bytes', { headers: { 'content-type': 'image/png' } }));
    try {
      await gateway.handleJoinRoom({ telegramId: 'i1', roomId: 'room-1', username: 'Guest' }, client);
      await expect(controller.updateProfile('room-1', request('i2'), body)).rejects.toMatchObject({ status: 403 });
      await expect(controller.updateProfile('room-1', request('i1', 'other'), body)).rejects.toMatchObject({ status: 403 });
      await expect(controller.updateProfile('room-1', request(), { socketId: 'other' })).rejects.toMatchObject({ status: 403 });
      expect(fetchMock).not.toHaveBeenCalled();
      await controller.updateProfile('room-1', request(), body);
      expect(fetchMock).toHaveBeenCalledWith(expect.stringMatching(/\/platform\/ide\/room-profile$/),
        expect.objectContaining({ headers: { authorization: 'Bearer test' }, redirect: 'error' }));
      expect(to).toHaveBeenLastCalledWith('room-1');
      await gateway.handleJoinRoom({ telegramId: 'i2', roomId: 'room-1' }, createClient('s2'));
      const [first, guest] = memberUpdates(roomEmit).at(-1).members;
      expect(guest.profile).toBeUndefined();
      expect(first.profile).not.toHaveProperty('position');
      expect(first).toMatchObject({ telegramId: 'i1', username: 'Guest', profile: {
        first_name: 'Иван', last_name: 'Иванов', avatar_url: expect.stringMatching(/^\/api\/room\/room-1\/profile\/avatar\//),
      } });
      expect(JSON.stringify(roomEmit.mock.calls)).not.toMatch(/secret|fake|image\/client|Bearer/);
      expect(roomService.upsertRoomMember).toHaveBeenCalledTimes(2);
      const key = first.profile.avatar_url.split('/').at(-1);
      await expect(controller.profileAvatar('other', key)).rejects.toMatchObject({ status: 404 });
      await expect(controller.profileAvatar('room-1', key)).resolves.toBeDefined();
      expect(fetchMock).toHaveBeenLastCalledWith(source, { redirect: 'error', signal: expect.anything() });
      await gateway.handleDisconnect(client);
      expect(memberUpdates(roomEmit).at(-1).members[0].profile).toBeUndefined();
      await expect(controller.profileAvatar('room-1', key)).rejects.toMatchObject({ status: 404 });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('updates and removes the server-provided teacher position even when the name and avatar are unchanged', async () => {
    const { gateway, sockets, roomEmit } = createGateway();
    const client = createClient('s1');
    sockets.set(client.id, client);
    await gateway.handleJoinRoom({ telegramId: 'i1', roomId: 'room-1' }, client);
    const names = { first_name: 'Иван', last_name: 'Иванов', avatar_url: null };
    const fetchMock = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(Response.json({ ...names, position: '  Разработчик  ' }))
      .mockResolvedValueOnce(Response.json({ ...names, position: 'Методист' }))
      .mockResolvedValueOnce(Response.json(names));
    try {
      for (const profile of [{ ...names, position: 'Разработчик' }, { ...names, position: 'Методист' }, names]) {
        await gateway.updateProfile('room-1', client.id, 'i1', 'Bearer test', false);
        expect(memberUpdates(roomEmit).at(-1).members[0].profile).toStrictEqual(profile);
      }
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('deduplicates unchanged profile broadcasts briefly but rotates avatars on account change', async () => {
    const { gateway, sockets, roomEmit } = createGateway();
    const client = createClient('s1');
    sockets.set(client.id, client);
    await gateway.handleJoinRoom({ telegramId: 'i1', roomId: 'room-1' }, client);
    let account = 123;
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({ first_name: 'Иван', last_name: 'Иванов', avatar_url: 'https://bot.innoprog.ru/image/client/' + account }));
    const update = (clear = false) => gateway.updateProfile('room-1', client.id, 'i1', 'Bearer test', clear);
    const key = () => memberUpdates(roomEmit).at(-1).members[0].profile.avatar_url.split('/').at(-1);
    try {
      await update(true);
      expect(memberUpdates(roomEmit)).toHaveLength(1);
      await update();
      const original = key();
      await update();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(memberUpdates(roomEmit)).toHaveLength(2);
      expect(key()).toEqual(original);
      account = 456;
      await update();
      expect(gateway.avatarSource('room-1', original)).toBeUndefined();
      const changed = key();
      expect(gateway.avatarSource('room-1', changed)).toBe('https://bot.innoprog.ru/image/client/456');
      jest.setSystemTime(Date.now() + 60_001);
      await update();
      expect(key()).not.toEqual(changed);
      await update(true);
      await update(true);
      expect(memberUpdates(roomEmit)).toHaveLength(5);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('discards late profile results after logout or socket replacement', async () => {
    const { gateway, sockets, roomEmit } = createGateway();
    const client = createClient('s1');
    sockets.set(client.id, client);
    const join = { telegramId: 'i1', roomId: 'room-1' };
    await gateway.handleJoinRoom(join, client);
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async () =>
      Response.json({ first_name: 'Иван', last_name: 'Иванов', avatar_url: null }));
    try {
      const update = () => gateway.updateProfile('room-1', client.id, 'i1', 'Bearer test', false);
      const pending = update();
      await gateway.updateProfile('room-1', client.id, 'i1', undefined, true);
      expect(await pending).toBe(false);
      expect(await update()).toBe(true);
      await gateway.handleJoinRoom(join, createClient('s2'));
      expect(memberUpdates(roomEmit).at(-1).members[0].profile).toBeUndefined();
      expect(await update()).toBe(false);
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('issues a common board only to current members of an active room', async () => {
    const { gateway } = createGateway(createRoom({ teacher: '101', createdAt: new Date(1700000000000) }));
    const teacher = createClient('teacher'), student = createClient('student');
    const a = { roomId: 'room-1', telegramId: '101', username: 'Ирина' };
    const b = { roomId: 'room-1', telegramId: 'student-1', username: 'Павел' };
    const previous = process.env.IDE_BOARD_SECRET;
    try {
      process.env.IDE_BOARD_SECRET = 'x'.repeat(32);
      await gateway.handleJoinRoom(a, teacher);
      await gateway.handleJoinRoom(b, student);
      teacher.data = { roomAuth: { roomId: a.roomId, userId: '101', exp: Date.now()/1000 + 60 } };
      const guest = createClient('visitor');
      const info = { roomId: a.roomId, telegramId: 'i48321' };
      await gateway.handleJoinRoom(info, guest);
      expect(gateway.boardAccess(guest, info)).toMatchObject({ name: 'Смелый тигр', creator: false, mascot: { animal: 'tiger' } });
      await gateway.handleEditMember(guest, { ...info, changeTelegramId: info.telegramId, username: 'Имя' });
      expect(gateway.boardAccess(guest, info).name).toBe('Имя');
      const first = gateway.boardAccess(teacher, a);
      expect(first).toMatchObject({ owner: '101', creator: true, created: 1700000000000 });
      expect(first.id).toMatch(/^ide_[a-f0-9]{64}$/);
      expect(gateway.boardAccess(student, b)).toMatchObject({ id: first.id, name: b.username, creator: false });
      expect(first.visitor).toMatch(/^[a-f0-9]{64}$/);
      expect(gateway.boardAccess(teacher, a).visitor).toEqual(first.visitor);
      expect(gateway.boardAccess(student, b).visitor).not.toEqual(first.visitor);
      expect(gateway.boardAccess(student, a)).toEqual({ ok: false });
      expect(gateway.boardAccess(student, { ...b, roomId: 'other' })).toEqual({ ok: false });
      gateway.activeRooms[0].completed = true;
      expect(gateway.boardAccess(teacher, a)).toEqual({ ok: false });
    } finally {
      if (previous === undefined) delete process.env.IDE_BOARD_SECRET;
      else process.env.IDE_BOARD_SECRET = previous;
    }
  });

  it('keeps the mobile heartbeat window above the ping interval', () => {
    expect(SOCKET_PING_INTERVAL_MS).toBeGreaterThanOrEqual(25_000);
    expect(SOCKET_PING_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(SOCKET_PING_TIMEOUT_MS).toBeGreaterThan(SOCKET_PING_INTERVAL_MS);
  });

  it('broadcasts all joined members without server-side isYourself', async () => {
    const { gateway, roomEmit } = createGateway();
    const teacher = createClient('socket-teacher');
    const student = createClient('socket-student');

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1', username: 'Teacher' },
      teacher,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'student-1', roomId: 'room-1', username: 'Student' },
      student,
    );

    const updates = memberUpdates(roomEmit);
    const lastUpdate = updates[updates.length - 1];

    expect(lastUpdate.members).toHaveLength(2);
    expect(lastUpdate.members.map((member) => member.telegramId)).toEqual([
      'teacher-1',
      'student-1',
    ]);
    expect(lastUpdate.members.every((member) => member.online)).toBe(true);
    expect(lastUpdate.members.some((member) => 'isYourself' in member)).toBe(
      false,
    );
  });

  it('keeps teacher privileges when a student opens the room first', async () => {
    const { gateway, roomService } = createGateway();
    const student = createClient('socket-student');
    const teacher = createClient('socket-teacher');

    await gateway.handleJoinRoom(
      { telegramId: 'student-1', roomId: 'room-1', username: 'Student' },
      student,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1', username: 'Teacher' },
      teacher,
    );

    expect(teacher.emit).toHaveBeenCalledWith(
      'joined',
      expect.objectContaining({ telegramId: 'teacher-1', isTeacher: true }),
    );

    await gateway.handleEditRoom(teacher, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
      language: 'bash',
    } as any);
    expect(roomService.editRoom).toHaveBeenCalledWith(
      'room-1',
      expect.objectContaining({ telegramId: 'teacher-1', language: 'bash' }),
    );
  });

  it.each([
    ['free', 0],
    ['platform:42', 1],
  ])('persists and broadcasts language changes from a joined student in %s', async (lessonKey, lessonRevision) => {
    const { gateway, roomService, roomEmit } = createGateway(createRoom({ lessonKey, lessonRevision }));
    const student = createClient('student-socket');
    await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'student-1' }, student);
    await gateway.handleEditRoom(student, {
      roomId: 'room-1', telegramId: 'student-1', language: 'js', lessonRevision,
    } as any);
    expect(roomService.changeLanguage).toHaveBeenCalledWith('room-1', 'student-1', 'js', lessonRevision);
    expect(roomService.editRoom).not.toHaveBeenCalled();
    expect(roomEmit).toHaveBeenCalledWith('room-edited', expect.objectContaining({ language: 'js' }));
  });

  it.each([
    { studentEditCodeEnabled: true },
    { studentCursorEnabled: true },
    { studentSelectionEnabled: true },
    { taskId: 'other-task' },
  ])('rejects student changes to owner settings: %j', async (settings) => {
    const { gateway, roomService } = createGateway();
    const student = createClient('student-socket');
    await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'student-1' }, student);
    await gateway.handleEditRoom(student, {
      roomId: 'room-1', telegramId: 'student-1', language: 'js', ...settings,
    } as any);
    expect(roomService.changeLanguage).not.toHaveBeenCalled();
    expect(roomService.editRoom).not.toHaveBeenCalled();
  });

  it('rejects language changes from a socket that has not joined', async () => {
    const { gateway, roomService } = createGateway();
    await gateway.handleEditRoom(createClient('outsider'), {
      roomId: 'room-1', telegramId: 'student-1', language: 'js',
    } as any);
    expect(roomService.changeLanguage).not.toHaveBeenCalled();
  });

  it('classifies a hidden-tab disconnect separately from ping timeouts', async () => {
    const { gateway } = createGateway();
    const client = createClient('socket-hidden');

    await gateway.handleJoinRoom(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-hidden',
      },
      client,
    );
    await expect(
      gateway.handleClientLifecycle(client, {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-hidden',
        state: 'hidden',
      }),
    ).resolves.toEqual({ ok: true, persisted: true });

    await gateway.handleDisconnect(client);

    expect(socketMetrics.render()).toContain(
      'ide_socket_disconnect_total{reason="hidden_tab"} 1',
    );
    expect(socketMetrics.render()).not.toContain('reason="ping_timeout"');
  });

  it('rejects hidden lifecycle claims from a socket outside the room', async () => {
    const { gateway } = createGateway();
    const client = createClient('socket-outsider');

    await expect(
      gateway.handleClientLifecycle(client, {
        telegramId: 'outsider',
        roomId: 'room-1',
        clientInstanceId: 'browser-outsider',
        state: 'hidden',
      }),
    ).resolves.toEqual({ ok: false });
  });

  it('measures a successful reconnect for the same browser instance', async () => {
    const { gateway } = createGateway();
    const first = createClient('socket-first');
    const second = createClient('socket-second');

    await gateway.handleJoinRoom(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-stable',
      },
      first,
    );
    (gateway as any).disconnectReasons.set(first.id, 'ping timeout');
    await gateway.handleDisconnect(first);
    jest.advanceTimersByTime(2_000);
    await gateway.handleJoinRoom(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-stable',
      },
      second,
    );

    const rendered = socketMetrics.render();
    expect(rendered).toContain(
      'ide_socket_disconnect_total{reason="ping_timeout"} 1',
    );
    expect(rendered).toContain(
      'ide_socket_reconnect_success_total{reason="ping_timeout"} 1',
    );
    expect(rendered).toContain(
      'ide_socket_reconnect_duration_seconds_count{reason="ping_timeout"} 1',
    );
  });

  it('restores the persisted teacher name on the first signed join', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    roomService.upsertRoomMember.mockResolvedValue({
      telegramId: 'teacher-1',
      username: 'Артемий Королёв',
    });

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    expect(teacher.emit).toHaveBeenCalledWith(
      'joined',
      expect.objectContaining({
        telegramId: 'teacher-1',
        username: 'Артемий Королёв',
        isTeacher: true,
      }),
    );
  });

  it('rejects an empty language before it reaches the database', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');

    await gateway.handleEditRoom(teacher, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
      language: '',
    } as any);

    expect(roomService.editRoom).not.toHaveBeenCalled();
    expect(teacher.emit).toHaveBeenCalledWith('edit-room:error', {
      message: 'Неподдерживаемый язык программирования',
    });
  });

  it('updates clientId on repeated join by the same member', async () => {
    const { gateway } = createGateway();
    const firstClient = createClient('socket-old');
    const secondClient = createClient('socket-new');

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      firstClient,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      secondClient,
    );
    await gateway.handleDisconnect(firstClient);

    expect(gateway.activeRooms[0].members).toHaveLength(1);
    expect(gateway.activeRooms[0].members[0]).toMatchObject({
      telegramId: 'teacher-1',
      clientId: 'socket-new',
      online: true,
    });
  });

  it('disconnects the previous socket when the same member rejoins', async () => {
    const { gateway, sockets } = createGateway();
    const firstClient = createClient('socket-old');
    const secondClient = createClient('socket-new');
    sockets.set(firstClient.id, firstClient);
    sockets.set(secondClient.id, secondClient);

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      firstClient,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      secondClient,
    );

    expect(firstClient.emit).toHaveBeenCalledWith('room-session-replaced', {
      roomId: 'room-1',
    });
    expect(firstClient.leave).toHaveBeenCalledWith('room-1');
    expect(firstClient.disconnect).toHaveBeenCalledWith(true);
    expect(gateway.activeRooms[0].members).toHaveLength(1);
    expect(gateway.activeRooms[0].members[0]).toMatchObject({
      telegramId: 'teacher-1',
      clientId: 'socket-new',
      online: true,
    });
  });

  it('silently replaces a stale socket from the same browser instance', async () => {
    const { gateway, sockets } = createGateway();
    const firstClient = createClient('socket-old');
    const secondClient = createClient('socket-new');
    sockets.set(firstClient.id, firstClient);
    sockets.set(secondClient.id, secondClient);

    await gateway.handleJoinRoom(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'same-browser-instance',
      } as any,
      firstClient,
    );
    await gateway.handleJoinRoom(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'same-browser-instance',
      } as any,
      secondClient,
    );

    expect(firstClient.emit).not.toHaveBeenCalledWith(
      'room-session-replaced',
      expect.anything(),
    );
    expect(firstClient.disconnect).toHaveBeenCalledWith(true);
  });

  it('replaces a previous identity on the same socket in one room', async () => {
    const { gateway } = createGateway();
    const client = createClient('socket-1');

    await gateway.handleJoinRoom(
      { telegramId: 'i123456', roomId: 'room-1', username: 'User' },
      client,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1', username: 'Teacher' },
      client,
    );

    expect(gateway.activeRooms[0].members).toHaveLength(1);
    expect(gateway.activeRooms[0].members[0]).toMatchObject({
      telegramId: 'teacher-1',
      clientId: 'socket-1',
      online: true,
    });
  });

  it('marks the disconnected socket offline in every active room', async () => {
    const { gateway, roomEmit } = createGateway();
    gateway.activeRooms = [
      {
        ...createRoom({ id: 'room-1' }),
        members: [
          { clientId: 'socket-1', telegramId: 'teacher-1', online: true },
          { clientId: 'socket-2', telegramId: 'student-1', online: true },
        ],
      },
      {
        ...createRoom({ id: 'room-2' }),
        members: [
          { clientId: 'socket-1', telegramId: 'teacher-1', online: true },
          { clientId: 'socket-3', telegramId: 'student-2', online: true },
        ],
      },
    ] as any;

    await gateway.handleDisconnect(createClient('socket-1'));

    expect(gateway.activeRooms[0].members[0].online).toBe(false);
    expect(gateway.activeRooms[1].members[0].online).toBe(false);
    expect(memberUpdates(roomEmit)).toHaveLength(2);
  });

  it('persists code edits shortly after receiving a yjs update', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1', username: 'Teacher' },
      teacher,
    );

    const doc = new Y.Doc();
    doc.getText('codemirror').insert(0, 'print("saved")');
    const update = Y.encodeStateAsUpdate(doc);

    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update,
    });

    expect(roomService.saveRoomSnapshot).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1000);

    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(1);
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledWith(
      'room-1',
      expect.any(String),
    );
  });

  it('performs a bidirectional state-vector handshake', async () => {
    const { gateway } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    const serverSource = new Y.Doc();
    serverSource.getText('codemirror').insert(0, 'server code');
    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update: Y.encodeStateAsUpdate(serverSource),
    });

    const clientDoc = new Y.Doc();
    const response = await gateway.handleCodeSyncInit(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        stateVector: Y.encodeStateVector(clientDoc),
      },
      teacher,
    );

    expect(response.ok).toBe(true);
    Y.applyUpdate(clientDoc, response.serverUpdate!);
    expect(clientDoc.getText('codemirror').toString()).toBe('server code');
  });

  it('acknowledges a sequenced update only after the snapshot is persisted', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'offline edit');
    let settled = false;
    const responsePromise = gateway
      .handleCodeSyncUpdate(
        {
          telegramId: 'teacher-1',
          roomId: 'room-1',
          clientInstanceId: 'browser-1',
          sequence: 7,
          update: Y.encodeStateAsUpdate(source),
        },
        teacher,
      )
      .then((value) => {
        settled = true;
        return value;
      });

    await Promise.resolve();
    expect(settled).toBe(false);
    expect(roomService.saveRoomSnapshot).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1_000);
    await expect(responsePromise).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 7,
    });
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(1);
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);
  });

  it('does not rebroadcast a durable update already applied by the fast channel', async () => {
    const { gateway } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    teacher.broadcast.to.mockClear();

    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'fast then durable');
    const update = Y.encodeStateAsUpdate(source);
    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update,
    });
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);

    const response = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        sequence: 8,
        update,
      },
      teacher,
    );
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(response).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 8,
    });
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);
  });

  it('does not rebroadcast a fast update already applied by the durable channel', async () => {
    const { gateway } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    teacher.broadcast.to.mockClear();

    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'durable then fast');
    const update = Y.encodeStateAsUpdate(source);
    const response = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        sequence: 9,
        update,
      },
      teacher,
    );
    await Promise.resolve();
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);

    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update,
    });
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1_000);
    await expect(response).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 9,
    });
  });

  it('broadcasts a deletion-only durable update on its first application', async () => {
    const { gateway } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    const source = new Y.Doc();
    let update = new Uint8Array();
    source.on('update', (value: Uint8Array) => {
      update = new Uint8Array(value);
    });
    source.getText('codemirror').insert(0, 'delete me');
    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update,
    });
    teacher.broadcast.to.mockClear();

    source.getText('codemirror').delete(0, source.getText('codemirror').length);
    const response = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        sequence: 10,
        update,
      },
      teacher,
    );
    await Promise.resolve();

    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);
    expect(
      teacher.broadcast.to.mock.results.at(-1).value.emit,
    ).toHaveBeenCalledWith(
      'code-edit-action',
      expect.objectContaining({ update }),
    );
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(response).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 10,
    });
  });

  it('broadcasts all integrated content when dependent updates arrive out of order', async () => {
    const { gateway } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    teacher.broadcast.to.mockClear();

    const source = new Y.Doc();
    const updates: Uint8Array[] = [];
    source.on('update', (update: Uint8Array) => {
      updates.push(new Uint8Array(update));
    });
    source.getText('codemirror').insert(0, 'a');
    source.getText('codemirror').insert(1, 'b');

    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update: updates[1],
    });
    expect(teacher.broadcast.to).not.toHaveBeenCalled();

    await gateway.handleCodeEdit(teacher, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      update: updates[0],
    });
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);
    const broadcast = teacher.broadcast.to.mock.results[0].value.emit.mock.calls.find(
      ([event]: [string]) => event === 'code-edit-action',
    )![1].update;
    const replica = new Y.Doc();
    Y.applyUpdate(replica, broadcast);
    expect(replica.getText('codemirror').toString()).toBe('ab');
  });

  it('deduplicates a repeated browser sequence including concurrent retries', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'one durable update');
    const payload = {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      clientInstanceId: 'browser-1',
      sequence: 9,
      update: Y.encodeStateAsUpdate(source),
    };

    const first = gateway.handleCodeSyncUpdate(payload, teacher);
    const retry = gateway.handleCodeSyncUpdate(payload, teacher);
    await jest.advanceTimersByTimeAsync(1_000);

    await expect(first).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 9,
    });
    await expect(retry).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 9,
    });
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(1);
    expect(teacher.broadcast.to).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge persistence when saving the snapshot fails', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    roomService.saveRoomSnapshot.mockRejectedValueOnce(new Error('db offline'));
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'not acknowledged');
    const payload = {
      telegramId: 'teacher-1',
      roomId: 'room-1',
      clientInstanceId: 'browser-1',
      sequence: 11,
      update: Y.encodeStateAsUpdate(source),
    };
    const responsePromise = gateway.handleCodeSyncUpdate(payload, teacher);

    await jest.advanceTimersByTimeAsync(1_000);
    await expect(responsePromise).resolves.toEqual({
      ok: false,
      sequence: 11,
      error: 'Не удалось сохранить изменение кода',
    });

    const retryPromise = gateway.handleCodeSyncUpdate(payload, teacher);
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(retryPromise).resolves.toEqual({
      ok: true,
      persisted: true,
      sequence: 11,
    });
  });

  it('times out a stuck snapshot acknowledgement and releases the sequence cache', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    (gateway as any).SNAPSHOT_ACK_TIMEOUT_MS = 2_000;
    roomService.saveRoomSnapshot.mockImplementationOnce(
      () => new Promise<void>(() => undefined),
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'wait safely');

    const responsePromise = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-stuck',
        sequence: 12,
        update: Y.encodeStateAsUpdate(source),
      },
      teacher,
    );
    await jest.advanceTimersByTimeAsync(2_000);

    await expect(responsePromise).resolves.toEqual({
      ok: false,
      sequence: 12,
      error: 'Не удалось сохранить изменение кода',
    });
    expect((gateway as any).codeSyncRequests.size).toBe(0);
    expect((gateway as any).snapshotWaiters.size).toBe(0);
  });

  it('flushes a newer document version when an edit arrives during a save', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');
    let resolveFirstSave!: () => void;
    roomService.saveRoomSnapshot
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveFirstSave = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    const firstDoc = new Y.Doc();
    firstDoc.getText('codemirror').insert(0, 'first');
    const first = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        sequence: 1,
        update: Y.encodeStateAsUpdate(firstDoc),
      },
      teacher,
    );
    await jest.advanceTimersByTimeAsync(1_000);
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(1);

    const secondDoc = new Y.Doc();
    secondDoc.getText('codemirror').insert(0, 'second');
    const second = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'teacher-1',
        roomId: 'room-1',
        clientInstanceId: 'browser-1',
        sequence: 2,
        update: Y.encodeStateAsUpdate(secondDoc),
      },
      teacher,
    );
    resolveFirstSave();
    await Promise.resolve();
    await Promise.resolve();

    await expect(first).resolves.toEqual(expect.objectContaining({ ok: true }));
    await expect(second).resolves.toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(2);
    expect((gateway as any).snapshotDirtyRooms.has('room-1')).toBe(false);
  });

  it('delivers edits made across a disconnect to a second room participant', async () => {
    const { gateway } = createGateway();
    const student = createClient('socket-student');
    const teacher = createClient('socket-teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'student-1', roomId: 'room-1' },
      student,
    );
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      teacher,
    );

    const studentDoc = new Y.Doc();
    const teacherReplica = new Y.Doc();
    let firstUpdate = new Uint8Array();
    studentDoc.on('update', (update: Uint8Array) => {
      firstUpdate = new Uint8Array(update);
    });
    studentDoc.getText('codemirror').insert(0, 'before ');
    const first = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'student-1',
        roomId: 'room-1',
        clientInstanceId: 'student-browser',
        sequence: 1,
        update: firstUpdate,
      },
      student,
    );
    await jest.advanceTimersByTimeAsync(1_000);
    await first;
    const firstBroadcast = student.broadcast.to.mock.results.at(-1).value.emit;
    Y.applyUpdate(
      teacherReplica,
      firstBroadcast.mock.calls.find(
        ([event]: [string]) => event === 'code-edit-action',
      )![1].update,
    );

    await gateway.handleDisconnect(student);
    let offlineUpdate = new Uint8Array();
    studentDoc.on('update', (update: Uint8Array) => {
      offlineUpdate = new Uint8Array(update);
    });
    studentDoc.getText('codemirror').insert(7, 'offline');
    const reconnectedStudent = createClient('socket-student-new');
    await gateway.handleJoinRoom(
      {
        telegramId: 'student-1',
        roomId: 'room-1',
        clientInstanceId: 'student-browser',
      },
      reconnectedStudent,
    );
    const second = gateway.handleCodeSyncUpdate(
      {
        telegramId: 'student-1',
        roomId: 'room-1',
        clientInstanceId: 'student-browser',
        sequence: 2,
        update: offlineUpdate,
      },
      reconnectedStudent,
    );
    await jest.advanceTimersByTimeAsync(1_000);
    await second;
    const secondBroadcast =
      reconnectedStudent.broadcast.to.mock.results.at(-1).value.emit;
    Y.applyUpdate(
      teacherReplica,
      secondBroadcast.mock.calls.find(
        ([event]: [string]) => event === 'code-edit-action',
      )![1].update,
    );

    expect(teacherReplica.getText('codemirror').toString()).toBe(
      'before offline',
    );
  });

  it('records presence across active rooms in one write per heartbeat and on shutdown', async () => {
    const { gateway, roomService } = createGateway();
    const startPresence = jest.fn().mockResolvedValue(true);
    const recordPresence = jest.fn().mockResolvedValue(undefined);
    Object.assign(roomService, { startPresence, recordPresence });
    roomService.getRoom.mockImplementation(async id => createRoom({ id }));

    for (const roomId of ['room-1', 'room-2']) {
      const client = createClient(roomId);
      client.data = { roomAuth: { roomId, userId: 'teacher-1', exp: Math.floor(Date.now() / 1000) + 60 } };
      await gateway.handleJoinRoom({ roomId, telegramId: 'teacher-1' }, client);
    }
    const ids = startPresence.mock.calls.map(([id]) => id);
    expect(ids).toHaveLength(2);

    await jest.advanceTimersByTimeAsync(30_000);
    expect(recordPresence).toHaveBeenCalledTimes(1);
    expect(recordPresence).toHaveBeenLastCalledWith(ids, expect.any(Date), false);

    await gateway.beforeApplicationShutdown('SIGTERM');
    await jest.advanceTimersByTimeAsync(30_000);
    expect(recordPresence).toHaveBeenCalledTimes(2);
    expect(recordPresence).toHaveBeenLastCalledWith(ids, expect.any(Date), true);
  });

  it('flushes active room snapshots before application shutdown', async () => {
    const { gateway, roomService } = createGateway();
    const teacher = createClient('socket-teacher');

    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1', username: 'Teacher' },
      teacher,
    );

    await gateway.beforeApplicationShutdown('SIGTERM');

    expect(roomService.saveRoomSnapshot).toHaveBeenCalledTimes(1);
    expect(roomService.saveRoomSnapshot).toHaveBeenCalledWith(
      'room-1',
      expect.any(String),
    );
  });
});

describe('RoomGateway events', () => {
  it('rejects a missing room and joins a new participant', async () => {
    const missing = createGateway(null as any);
    const client = createClient('socket-1');
    await missing.gateway.handleJoinRoom(
      { telegramId: 'student', roomId: 'missing' },
      client,
    );
    expect(client.emit).toHaveBeenCalledWith('join-room:error', {
      message: 'Комната не найдена',
    });

    const joined = createGateway();
    await joined.gateway.handleJoinRoom(
      { telegramId: 'new-student', roomId: 'room-1', username: 'New' },
      client,
    );
    expect(joined.roomService.joinRoom).toHaveBeenCalledWith(
      'room-1',
      'new-student',
    );
    expect(joined.roomService.upsertRoomMember).toHaveBeenCalled();
  });

  it('edits room permissions only for the active teacher', async () => {
    const { gateway, roomService, roomEmit } = createGateway();
    roomService.editRoom.mockResolvedValue(
      createRoom({ studentCursorEnabled: false }),
    );
    const client = createClient('teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      client,
    );
    await gateway.handleEditRoom(client, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
      studentCursorEnabled: false,
    } as any);
    expect(roomService.editRoom).toHaveBeenCalled();
    expect(roomEmit).toHaveBeenCalledWith(
      'room-edited',
      expect.objectContaining({ id: 'room-1' }),
    );

    roomService.getRoom.mockResolvedValueOnce(createRoom({ teacher: 'other' }));
    await gateway.handleEditRoom(client, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
    } as any);
    expect(client.emit).toHaveBeenCalledWith('edit-room:error', {
      message: 'Недостаточно прав для изменения настроек комнаты',
    });
  });

  it('validates and broadcasts cursor updates', () => {
    const { gateway } = createGateway();
    const client = createClient('socket');
    gateway.handleCursor(client, {
      roomId: 'missing',
      telegramId: 'student',
      position: [1, 2],
      logs: [],
    });
    gateway.activeRooms = [
      {
        ...createRoom(),
        members: [
          {
            telegramId: 'student',
            clientId: 'socket',
            online: true,
            userColor: '#fff',
          },
        ],
      },
    ] as any;
    gateway.handleCursor(client, {
      roomId: 'room-1',
      telegramId: 'student',
      position: [1],
      logs: [],
    });
    gateway.handleCursor(client, {
      roomId: 'room-1',
      telegramId: 'student',
      position: [4, 5],
      logs: [],
    });
    expect(client.broadcast.to).toHaveBeenCalledWith('room-1');
    expect(
      client.broadcast.to.mock.results.at(-1).value.emit,
    ).toHaveBeenCalledWith(
      'cursor-action',
      expect.objectContaining({ position: [4, 5], userColor: '#fff' }),
    );
  });

  it.each([
    ['joined member', {}, {}, true],
    ['disabled cursors', { studentCursorEnabled: false }, {}, false],
    ['completed room', { completed: true }, {}, false],
    ['previous lesson', {}, { lessonRevision: 2 }, false],
    ['invalid progress', {}, { progress: Infinity }, false],
    ['nonmember socket', {}, { outsider: true }, false],
  ] as const)('shares task scrolling only when allowed: %s', async (_name, room, overrides, expected) => {
    const { gateway } = createGateway(createRoom({ lessonRevision: 3, ...room }));
    const teacher = createClient('owner');
    const student = createClient('student');
    await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'teacher-1' }, teacher);
    if (!('outsider' in overrides)) {
      await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'student-1' }, student);
    }
    gateway.handleTaskScroll(student, {
      roomId: 'room-1', telegramId: 'student-1', lessonRevision: 3,
      taskId: null, progress: 0.5, ...overrides,
    });
    if (expected) {
      expect(student.broadcast.to).toHaveBeenCalledWith('room-1');
      expect(student.broadcast.to.mock.results.at(-1).value.emit).toHaveBeenCalledWith(
        'task-scroll-action', { roomId: 'room-1', lessonRevision: 3, taskId: null, progress: 0.5 },
      );
    } else {
      expect(student.broadcast.to).not.toHaveBeenCalled();
    }
  });

  it('shares completion settings only from a current signed teacher and replays them on join', async () => {
    const { gateway, roomEmit } = createGateway();
    const join = async (id: string, userId: string) => {
      const client = createClient(id);
      client.data = { roomAuth: { roomId: 'room-1', userId, exp: Date.now() / 1000 + 300 } };
      await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: userId }, client);
      return client;
    };
    const owner = await join('owner', 'teacher-1');
    expect(gateway.handleCompletionGet(owner)).toEqual({ ok: true, mode: 'personal' });
    expect(gateway.handleCompletionSet(owner, { mode: 'wrong' })).toEqual({ ok: false });
    expect(gateway.handleCompletionSet(owner, { mode: 'off' })).toEqual({ ok: true, mode: 'off' });
    expect(roomEmit).toHaveBeenCalledWith('editorCompletion', { mode: 'off' });
    const student = await join('student', 'student-1');
    expect(student.emit).toHaveBeenCalledWith('editorCompletion', { mode: 'off' });
    expect(gateway.handleCompletionSet(student, { mode: 'auto' })).toEqual({ ok: false });
    expect(gateway.handleCompletionGet(student)).toEqual({ ok: true, mode: 'off' });
    const replacement = await join('new', 'teacher-1');
    expect(gateway.handleCompletionSet(owner, { mode: 'auto' })).toEqual({ ok: false });
    expect(gateway.handleCompletionSet(replacement, { mode: 'manual' })).toEqual({ ok: true, mode: 'manual' });
    replacement.data.roomAuth.exp = 0;
    expect(gateway.handleCompletionSet(replacement, { mode: 'auto' })).toEqual({ ok: false });
    expect(gateway.handleCompletionGet(createClient('unknown'))).toEqual({ ok: false });
  });

  it('lets only the current owner show a place, even with student cursors disabled', async () => {
    const { gateway } = createGateway(createRoom({ lessonRevision: 3, studentCursorEnabled: false }));
    const owner = createClient('owner');
    const student = createClient('student');
    await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'teacher-1' }, owner);
    await gateway.handleJoinRoom({ roomId: 'room-1', telegramId: 'student-1' }, student);
    const payload = {
      roomId: 'room-1', telegramId: 'teacher-1', lessonRevision: 3, taskId: null,
      target: { panel: 'code' as const, index: 42, offset: 175 },
    };
    gateway.handleRoomFocus(student, { ...payload, telegramId: 'student-1' });
    gateway.handleRoomFocus(student, payload);
    gateway.handleRoomFocus(owner, { ...payload, lessonRevision: 2 });
    expect(student.broadcast.to).not.toHaveBeenCalled();
    expect(owner.broadcast.to).not.toHaveBeenCalled();

    gateway.handleRoomFocus(owner, payload);
    expect(owner.broadcast.to.mock.results[0].value.emit).toHaveBeenCalledWith(
      'room-focus-action', { roomId: 'room-1', lessonRevision: 3, taskId: null, target: payload.target },
    );
  });

  it('tracks caret, range and cleared selections', () => {
    const { gateway } = createGateway();
    const client = createClient('socket');
    const member: any = {
      telegramId: 'student',
      clientId: 'socket',
      online: true,
      userColor: '#fff',
    };
    gateway.activeRooms = [{ ...createRoom(), members: [member] }] as any;
    gateway.handleSelection(client, {
      roomId: 'room-1',
      telegramId: 'student',
      line: 2,
      column: 3,
    });
    expect(member.lastSelection).toEqual({ line: 2, column: 3 });
    gateway.handleSelection(client, {
      roomId: 'room-1', telegramId: 'student', line: 2, column: 4, editing: true,
    });
    expect(member.lastSelection).toEqual({ line: 2, column: 4, editing: true });
    gateway.handleSelection(client, {
      roomId: 'room-1',
      telegramId: 'student',
      selectionStart: { line: 1, column: 0 },
      selectionEnd: { line: 2, column: 2 },
      selectedText: 'abc',
    });
    expect(member.lastSelection.selectedText).toBe('abc');
    expect(member.lastSelection.editing).toBeUndefined();
    gateway.handleSelection(client, {
      roomId: 'room-1',
      telegramId: 'student',
      clearSelection: true,
    });
    expect(member.lastSelection).toEqual({});
  });

  it('enforces code edit permissions and broadcasts accepted updates', async () => {
    const { gateway } = createGateway(
      createRoom({
        studentEditCodeEnabled: false,
        students: ['student'],
      }),
    );
    const client = createClient('socket');
    await gateway.handleJoinRoom(
      { roomId: 'room-1', telegramId: 'student' },
      client,
    );
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'allowed edit');
    const update = Y.encodeStateAsUpdate(source);
    await gateway.handleCodeEdit(client, {
      roomId: 'room-1',
      telegramId: 'student',
      update,
    });
    expect(client.emit).toHaveBeenCalledWith('error', {
      message: 'Редактирование кода отключено в этой комнате',
    });
    gateway.activeRooms[0].studentEditCodeEnabled = true;
    await gateway.handleCodeEdit(client, {
      roomId: 'room-1',
      telegramId: 'student',
      update,
    });
    expect(
      client.broadcast.to.mock.results.at(-1).value.emit,
    ).toHaveBeenCalledWith(
      'code-edit-action',
      expect.objectContaining({ telegramId: 'student', update }),
    );
  });

  it('rejects invalid sync payloads without exposing an internal error', async () => {
    const { gateway } = createGateway();
    const client = createClient('socket-invalid');
    await gateway.handleJoinRoom(
      { roomId: 'room-1', telegramId: 'teacher-1' },
      client,
    );

    await expect(
      gateway.handleCodeSyncInit(
        {
          roomId: 'room-1',
          telegramId: 'teacher-1',
          clientInstanceId: 'browser-1',
          stateVector: { invalid: true } as any,
        },
        client,
      ),
    ).resolves.toEqual({
      ok: false,
      error: 'Не удалось синхронизировать код',
    });
  });

  it('rejects a sequenced update from a socket replaced by a newer join', async () => {
    const { gateway, roomService } = createGateway();
    const oldClient = createClient('socket-old');
    const currentClient = createClient('socket-current');
    await gateway.handleJoinRoom(
      { roomId: 'room-1', telegramId: 'teacher-1', clientInstanceId: 'old' },
      oldClient,
    );
    await gateway.handleJoinRoom(
      { roomId: 'room-1', telegramId: 'teacher-1', clientInstanceId: 'new' },
      currentClient,
    );
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'must not apply');

    await expect(
      gateway.handleCodeSyncUpdate(
        {
          roomId: 'room-1',
          telegramId: 'teacher-1',
          clientInstanceId: 'old-session',
          sequence: 1,
          update: Y.encodeStateAsUpdate(source),
        },
        oldClient,
      ),
    ).resolves.toEqual({
      ok: false,
      sequence: 1,
      error: 'Сессия комнаты устарела',
    });
    expect(roomService.saveRoomSnapshot).not.toHaveBeenCalled();

    oldClient.emit.mockClear();
    await gateway.handleCodeEdit(oldClient, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
      update: Y.encodeStateAsUpdate(source),
    });
    expect(oldClient.emit).toHaveBeenCalledWith('error', {
      message: 'Сессия комнаты устарела',
    });
    expect(roomService.saveRoomSnapshot).not.toHaveBeenCalled();
  });

  it('rejects sequenced updates outside an editable active room', async () => {
    const { gateway } = createGateway();
    const client = createClient('socket');
    const payload = {
      roomId: 'room-1',
      telegramId: 'student',
      clientInstanceId: 'browser-1',
      sequence: 1,
      update: new Uint8Array([0]),
    };

    await expect(
      gateway.handleCodeSyncUpdate(payload, client),
    ).resolves.toEqual({
      ok: false,
      sequence: 1,
      error: 'Комната не найдена',
    });

    gateway.activeRooms = [
      {
        ...createRoom({ completed: true }),
        members: [{ telegramId: 'student', clientId: 'socket', online: true }],
      },
    ] as any;
    await expect(
      gateway.handleCodeSyncUpdate(payload, client),
    ).resolves.toEqual({
      ok: false,
      sequence: 1,
      error: 'Комната завершена',
    });

    gateway.activeRooms[0].completed = false;
    gateway.activeRooms[0].studentEditCodeEnabled = false;
    await expect(
      gateway.handleCodeSyncUpdate(payload, client),
    ).resolves.toEqual({
      ok: false,
      sequence: 1,
      error: 'Редактирование кода отключено в этой комнате',
    });
  });

  it('allows a member or teacher to rename a room member', async () => {
    const { gateway, roomService, roomEmit } = createGateway();
    const client = createClient('socket');
    gateway.activeRooms = [
      {
        ...createRoom(),
        members: [{ telegramId: 'student', clientId: 'socket', online: true }],
      },
    ] as any;
    await gateway.handleEditMember(client, {
      roomId: 'room-1',
      telegramId: 'teacher-1',
      changeTelegramId: 'student',
      username: 'Alice',
    });
    expect(roomService.upsertRoomMember).toHaveBeenCalledWith(
      'room-1',
      'student',
      'Alice',
    );
    expect(roomEmit).toHaveBeenCalledWith(
      'members-updated',
      expect.objectContaining({ trigger: 'username-update' }),
    );
    await gateway.handleEditMember(client, {
      roomId: 'room-1',
      telegramId: 'stranger',
      changeTelegramId: 'student',
    });
    expect(client.emit).toHaveBeenCalledWith('error', {
      message: 'Участник не найден в комнате',
    });
  });

  it('closes an active teacher session', async () => {
    const { gateway, roomService, roomEmit } = createGateway();
    const client = createClient('teacher');
    await gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      client,
    );
    roomService.completeRoom.mockResolvedValue({ success: true });
    await gateway.handleCloseSession(client, {
      telegramId: 'teacher-1',
      roomId: 'room-1',
    });
    expect(roomService.completeRoom).toHaveBeenCalledWith('room-1');
    expect(gateway.activeRooms).toHaveLength(0);
    expect(roomEmit).toHaveBeenCalledWith('complete-session', {
      message: 'Учитель завершил сессию',
    });
  });

  it('loads a saved snapshot and preserves damaged stored data without resetting it', async () => {
    const source = new Y.Doc();
    source.getText('codemirror').insert(0, 'saved');
    const encoded = Buffer.from(Y.encodeStateAsUpdate(source)).toString(
      'base64',
    );
    const valid = createGateway();
    valid.roomService.getRoomSnapshot.mockResolvedValue(encoded);
    await valid.gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      createClient('valid'),
    );
    expect(valid.roomService.getRoomSnapshot).toHaveBeenCalled();

    const invalid = createGateway();
    invalid.roomService.getRoomSnapshot.mockResolvedValue('not-yjs');
    await invalid.gateway.handleJoinRoom(
      { telegramId: 'teacher-1', roomId: 'room-1' },
      createClient('invalid'),
    );
    expect(invalid.gateway.activeRooms).toHaveLength(0);
    expect(invalid.roomService.saveRoomSnapshot).not.toHaveBeenCalled();
  });
});

it.each(['py','cpp','java'])('one %s debugger host publishes frames, both members can step once per frame', async (language) => {
  const { gateway } = createGateway();
  const teacher = createClient('teacher'), student = createClient('student');
  const identity = { roomId: 'room-1', telegramId: 'teacher-1' };
  const pupil = { ...identity, telegramId: 'i1' };
  await gateway.handleJoinRoom(identity, teacher);
  await gateway.handleJoinRoom(pupil, student);
  Object.assign(gateway.activeRooms[0], {language});
  const value = { id:'a'.repeat(36), ready:false, running:true, prompt:null, source: 'abc', expanded: ['/0'], status: 'Строка 2', points: [2], output: '', error: '',
    pause: { line: 2, variables: [['items', 'list (1)', [['[0]', '3']]]], stack: ['double'] } };
  const frame = { ...identity, action: 'debug', value };
  const read = () => gateway.handleSharedConsole(student, { ...pupil, action: 'read' });
  expect(await gateway.handleSharedConsole(teacher, frame)).toEqual({ ok: true });
  for (const [client, payload] of [[student, frame], [student, { ...frame, ...pupil }],
    [teacher, { ...frame, revision: 1 }], [teacher, { ...frame, value: { ...value, points: [-1] } }]] as const) {
    expect(await gateway.handleSharedConsole(client, payload)).toEqual({ ok: false });
    expect(await read()).toMatchObject({ debug: value });
  }
  const command = { ...pupil, action:'debug-command', id:value.id, type:'next' };
  expect(await gateway.handleSharedConsole(student, {...command,type:'eval'})).toEqual({ok:false});
  expect(await gateway.handleSharedConsole(student, command)).toEqual({ok:true});
  expect(await gateway.handleSharedConsole(teacher, {...command,...identity})).toEqual({ok:false});
  await gateway.handleDisconnect(teacher);
  expect(await read()).toMatchObject({ debug: null });
});
