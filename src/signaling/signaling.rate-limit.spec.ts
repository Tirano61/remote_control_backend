import { Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Repository } from 'typeorm';
import { RemoteSession } from '../remote-sessions/entities/remote-session.entity';
import { RemoteSessionStatus } from '../remote-sessions/enums/remote-session-status.enum';
import { SignalingErrorCode } from './interfaces/signaling-ack.interface';
import {
  SignalingIdentity,
  SignalingParticipant,
  SignalingSocket,
} from './interfaces/signaling-participant.interface';
import { SessionParticipationService } from './participation/session-participation.service';
import { SignalingRealtimeService } from './realtime/signaling-realtime.service';
import { SIGNALING_RATE_LIMIT } from './signaling-rate-limit';
import { SignalingService } from './signaling.service';

describe('SignalingService: limite de mensajes por identidad', () => {
  const remoteSessionId = randomUUID();
  const limited = { delivered: false, error: SignalingErrorCode.RATE_LIMITED };

  let findOne: jest.Mock;
  let revalidate: jest.Mock;
  let emit: jest.Mock;
  let service: SignalingService;
  let now: number;

  const identityOf = (
    participant: SignalingParticipant,
    id: string,
  ): SignalingIdentity => ({
    participant,
    id,
    revalidate: () => revalidate() as Promise<boolean>,
    isCurrent: () => true,
  });

  const device = identityOf(SignalingParticipant.DEVICE, 'tablet-a');

  const newSocket = (): SignalingSocket => ({
    id: randomUUID(),
    data: {},
    join: jest.fn(),
    leave: jest.fn(),
  });

  const candidate = (socket: SignalingSocket, identity = device) =>
    service.relayIceCandidate(socket, identity, {
      remoteSessionId,
      candidate: 'candidate:1 1 UDP 2122252543 192.0.2.1 5000 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0,
    });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
    now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);

    findOne = jest.fn().mockResolvedValue({
      id: remoteSessionId,
      status: RemoteSessionStatus.ACTIVE,
    });
    revalidate = jest.fn().mockResolvedValue(true);
    emit = jest.fn().mockReturnValue(true);
    service = new SignalingService(
      { findOne } as unknown as Repository<RemoteSession>,
      {
        hasParticipantInSession: jest.fn().mockResolvedValue(true),
        emitToParticipantSession: emit,
      } as unknown as SignalingRealtimeService,
      new SessionParticipationService(),
    );
  });

  afterEach(() => jest.restoreAllMocks());

  it('deja pasar dos negociaciones completas seguidas con 140 candidatos cada una', async () => {
    const socket = newSocket();

    for (let negotiation = 0; negotiation < 2; negotiation++) {
      await service.join(socket, device, { remoteSessionId });
      await service.relayAnswer(socket, device, {
        remoteSessionId,
        sdp: 'v=0',
      });

      // Todos en el mismo instante: lo peor que puede hacer un cliente legitimo.
      const acks = await Promise.all(
        Array.from({ length: 140 }, () => candidate(socket)),
      );

      expect(acks.every((ack) => ack.delivered)).toBe(true);
    }
  });

  it('agotado, contesta RATE_LIMITED sin consultar PostgreSQL ni avisar al otro extremo', async () => {
    const socket = newSocket();
    await service.join(socket, device, { remoteSessionId });

    for (let i = 1; i < SIGNALING_RATE_LIMIT.capacity; i++)
      await candidate(socket);

    findOne.mockClear();
    revalidate.mockClear();
    emit.mockClear();

    expect(await candidate(socket)).toEqual(limited);
    expect(
      await service.relayOffer(socket, device, { remoteSessionId, sdp: 'v=0' }),
    ).toEqual(limited);
    expect(findOne).not.toHaveBeenCalled();
    expect(revalidate).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();

    // Un join de mas tampoco lo saca de la sesion en la que esta.
    expect(await service.join(socket, device, { remoteSessionId })).toEqual({
      joined: false,
      error: SignalingErrorCode.RATE_LIMITED,
    });
    expect(socket.data.remoteSessionId).toBe(remoteSessionId);

    // Y se recupera solo, sin volver a unirse.
    now += SIGNALING_RATE_LIMIT.refillIntervalMs;
    expect(await candidate(socket)).toMatchObject({ delivered: true });
  });

  it('cuenta por identidad: reconectar no lo evita y no afecta a nadie mas', async () => {
    const socket = newSocket();

    for (let i = 0; i < SIGNALING_RATE_LIMIT.capacity; i++)
      await candidate(socket);

    expect(await candidate(newSocket())).toEqual(limited);

    // El tecnico de la misma sesion, aunque tuviera el mismo id.
    for (const other of [
      identityOf(SignalingParticipant.DEVICE, 'tablet-b'),
      identityOf(SignalingParticipant.TECHNICIAN, 'tablet-a'),
    ]) {
      const own = newSocket();
      await service.join(own, other, { remoteSessionId });
      expect(await candidate(own, other)).toMatchObject({ delivered: true });
    }
  });
});
