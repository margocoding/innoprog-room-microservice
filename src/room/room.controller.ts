import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Logger,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  StreamableFile,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiNotFoundResponse,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Request, Response } from 'express';
import { CreateRoomDto } from './dto/create-room-dto';
import { EditRoomDto } from './dto/edit-room-dto';
import { GetRoomsDto } from './dto/get-rooms-dto';
import { RoomRdo } from './rdo/room-rdo';
import { RoomGateway } from './room.gateway';
import { fetchRoomAvatar } from './room-profile';
import { RoomService } from './room.service';
import { AuthRoomGuard } from './auth-room.guard';
import { AuthRoomCreateGuard } from './auth-room-create.guard';
import { DeleteRoomDto } from './dto/delete-room-dto';
import { AppService } from 'src/app.service';
import { CreateAnonymousRoomTokenDto } from './dto/create-anonymous-room-token-dto';
import { ExchangeRoomLaunchCodeDto } from './dto/exchange-room-launch-code-dto';

@ApiTags('Room')
@Controller('room')
@UsePipes(new ValidationPipe({ whitelist: true }))
export class RoomController {
  private readonly logger = new Logger(RoomController.name);

  constructor(
    private readonly roomService: RoomService,
    private readonly appService: AppService,
    private readonly gateway: RoomGateway,
  ) { }

  @Header('Cache-Control', 'private, no-store')
  @Post('/:id/profile')
  async updateProfile(@Param('id') id: string, @Req() request: Request, @Body() body: { socketId?: unknown; clear?: boolean }) {
    const raw = request.headers['x-room-token'];
    const claims = typeof raw === 'string' && raw.length <= 4096
      ? this.appService.verifyRoomToken(raw, id) : undefined;
    if (!claims || typeof body?.socketId !== 'string' || body.socketId.length > 128 ||
        !await this.gateway.updateProfile(id, body.socketId, claims.userId, request.headers.authorization, body.clear === true)) {
      throw new ForbiddenException('Profile unavailable');
    }
    return { ok: true };
  }

  @Header('Cache-Control', 'private, no-store')
  @Header('X-Content-Type-Options', 'nosniff')
  @Get('/:id/profile/avatar/:key')
  async profileAvatar(@Param('id') id: string, @Param('key') key: string) {
    const source = this.gateway.avatarSource(id, key);
    const image = source && await fetchRoomAvatar(source);
    if (!image || this.gateway.avatarSource(id, key) !== source) throw new NotFoundException();
    return new StreamableFile(image.bytes, { type: image.type });
  }

  private async lessonOwner(id: string, request: Request) {
    const token = request.headers['x-room-token'];
    const claims = typeof token === 'string' && token.length <= 4096
      ? this.appService.verifyRoomToken(token, id) : undefined;
    const room = claims && await this.roomService.getRoom(id);
    if (!claims || !room || room.teacher !== claims.userId) {
      throw new ForbiddenException('Выбор задач доступен владельцу комнаты');
    }
    return claims.userId;
  }

  @Header('Cache-Control', 'private, no-store')
  @Get('/:id/lessons/modules')
  async lessonModules(@Param('id') id: string, @Req() request: Request) {
    return this.roomService.platformLesson(await this.lessonOwner(id, request), 'modules');
  }

  @Header('Cache-Control', 'private, no-store')
  @Get('/:id/lessons/platform')
  async lessonCatalog(@Param('id') id: string, @Req() request: Request, @Query() query: Record<string, unknown>) {
    const owner = await this.lessonOwner(id, request);
    if (typeof query.module !== 'string' || !/^\d{1,9}$/.test(query.module)) {
      throw new BadRequestException('Выберите модуль');
    }
    const params = new URLSearchParams({ module: query.module });
    if (typeof query.q === 'string') params.set('q', query.q.slice(0, 120));
    if (typeof query.page === 'string' && /^\d{1,4}$/.test(query.page)) params.set('page', query.page);
    return this.roomService.platformLesson(owner, 'tasks?' + params);
  }

  @Header('Cache-Control', 'private, no-store')
  @Get('/:id/lessons/personal')
  async personalLessons(@Param('id') id: string, @Req() request: Request) {
    return this.roomService.listPersonalLessons(await this.lessonOwner(id, request));
  }

  @Header('Cache-Control', 'private, no-store')
  @Post('/:id/lessons/personal')
  async createPersonalLesson(@Param('id') id: string, @Req() request: Request, @Body() body: unknown) {
    return this.roomService.createPersonalLesson(await this.lessonOwner(id, request), body);
  }

  @Header('Cache-Control', 'private, no-store')
  @Put('/:id/lessons/personal/:taskId')
  async updatePersonalLesson(@Param('id') id: string, @Param('taskId') taskId: string, @Req() request: Request, @Body() body: unknown) {
    return this.roomService.updatePersonalLesson(await this.lessonOwner(id, request), taskId, body);
  }

  @Header('Cache-Control', 'private, no-store')
  @Delete('/:id/lessons/personal/:taskId')
  async deletePersonalLesson(@Param('id') id: string, @Param('taskId') taskId: string, @Req() request: Request) {
    return this.roomService.deletePersonalLesson(await this.lessonOwner(id, request), taskId);
  }

  @Get('/:id/execution-access')
  async executionAccess(@Param('id') id: string, @Req() request: Request): Promise<{ ok: true; userId: string }> {
    const raw = request.headers['x-room-token'];
    const token = typeof raw === 'string' && raw.length <= 4096 ? raw : '';
    // Always enforce signed room access, regardless of legacy join settings.
    const claims = this.appService.verifyRoomToken(token, id);
    if (!claims) throw new ForbiddenException('Invalid room access');
    const room = await this.roomService.getRoom(id);
    if (!room || (room.teacher !== claims.userId && !room.students.includes(claims.userId))) {
      throw new ForbiddenException('Room membership required');
    }
    // Preserve existing access to completed lesson rooms; deleting the room
    // revokes this capability immediately without distributing its signing key.
    return { ok: true, userId: claims.userId };
  }

  @ApiOperation({ summary: 'Create room' })
  @ApiResponse({ status: 200, type: RoomRdo })
  @UseGuards(AuthRoomCreateGuard)
  @Post('/')
  async createRoom(@Body() dto: CreateRoomDto): Promise<RoomRdo> {
    const room = await this.roomService.createRoom(dto);
    let roomLaunchCode: string;
    try {
      roomLaunchCode = await this.appService.createRoomLaunchCode(room.id, room.teacher);
    } catch (error) {
      try {
        await this.roomService.deleteRoom(room.id, room.teacher);
      } catch (rollbackError) {
        this.logger.error(
          `Failed to roll back room ${room.id}: ${rollbackError?.constructor?.name || 'Error'}`,
        );
      }
      this.logger.error(
        `Launch store unavailable for room ${room.id}: ${error?.constructor?.name || 'Error'}`,
      );
      throw new ServiceUnavailableException(
        'Не удалось подготовить безопасный вход в комнату',
      );
    }
    return {
      ...room,
      roomToken: this.appService.createRoomToken(room.id, room.teacher),
      roomLaunchCode,
    };
  }

  @ApiOperation({ summary: 'Exchange one-time room launch code' })
  @Post('/:id/launch')
  async exchangeRoomLaunchCode(
    @Param('id') id: string,
    @Body() dto: ExchangeRoomLaunchCodeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ telegramId: string; roomToken: string }> {
    const launch = await this.appService.consumeRoomLaunchCode(
      dto.launchCode,
      id,
      dto.browserNonce,
    );
    if (!launch) {
      throw new NotFoundException('Launch code not found or expired');
    }
    const roomToken = this.appService.createRoomToken(id, launch.userId);
    if (!roomToken) {
      throw new NotFoundException('Room token unavailable');
    }
    this.clearLegacyRoomSessionCookies(response, request.headers.cookie);
    this.setRoomSessionCookie(response, id, launch.userId);
    return { telegramId: launch.userId, roomToken };
  }

  @ApiOperation({ summary: 'Create anonymous signed room token' })
  @ApiResponse({ status: 200, example: { telegramId: 'i123456', roomToken: 'v1...' } })
  @ApiNotFoundResponse({
    example: new NotFoundException('Room not found').getResponse(),
  })
  @Post('/:id/token')
  async createAnonymousRoomToken(
    @Param('id') id: string,
    @Body() dto: CreateAnonymousRoomTokenDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ telegramId: string; roomToken?: string }> {
    const room = await this.roomService.getRoom(id);
    if (!room) {
      throw new NotFoundException('Room not found');
    }

    const cookieName = this.appService.getRoomSessionCookieName(id);
    const cookieToken = this.readCookie(request.headers.cookie, cookieName);
    const existing = cookieToken
      ? this.appService.verifyRoomBrowserSession(cookieToken, id)
      : undefined;
    if (!existing) {
      let admitted: boolean;
      try { admitted = await this.appService.admitGuestToken(id); }
      catch { throw new ServiceUnavailableException('Вход в комнату временно недоступен'); }
      if (!admitted) throw new ForbiddenException('Превышен лимит новых гостей. Повторите позже');
      if ((room.students ?? []).filter(x => /^i\d+$/.test(x)).length >= 64 || (room.students ?? []).length >= 128) {
        throw new ForbiddenException('Достигнут лимит участников комнаты');
      }
    }
    const telegramId = existing?.userId
      || this.appService.createAnonymousRoomUserId();
    this.clearLegacyRoomSessionCookies(response, request.headers.cookie);
    this.setRoomSessionCookie(response, id, telegramId);
    return {
      telegramId,
      roomToken: this.appService.createRoomToken(id, telegramId),
    };
  }

  private readCookie(header: string | undefined, name: string): string {
    for (const part of String(header || '').split(';')) {
      const [rawName, ...rawValue] = part.trim().split('=');
      if (rawName === name) {
        try { return decodeURIComponent(rawValue.join('=')); } catch { return ''; }
      }
    }
    return '';
  }

  private setRoomSessionCookie(
    response: Response,
    roomId: string,
    userId: string,
  ): void {
    const session = this.appService.createRoomBrowserSession(roomId, userId);
    if (!session) {
      return;
    }
    response.cookie(
      this.appService.getRoomSessionCookieName(roomId),
      session,
      {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: `/api/room/${encodeURIComponent(roomId)}`,
        maxAge: 365 * 24 * 60 * 60 * 1000,
      },
    );
  }

  private clearLegacyRoomSessionCookies(
    response: Response,
    cookieHeader: string | undefined,
  ): void {
    const legacyCookieNames = new Set(
      String(cookieHeader || '')
        .split(';')
        .map((part) => part.trim().split('=', 1)[0])
        .filter((name) => /^ide_room_session_[a-f0-9]{20}$/.test(name)),
    );
    for (const name of legacyCookieNames) {
      response.clearCookie(name, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        path: '/',
      });
    }
  }

  @ApiOperation({ summary: 'Get all rooms by telegram id ' })
  @ApiResponse({ status: 200, type: [RoomRdo] })
  @UseGuards(AuthRoomGuard)
  @Get('/:telegramId')
  async getRooms(
    @Param('telegramId') telegramId: string,
    @Query() dto: GetRoomsDto,
    @Req() request: Request,
  ): Promise<{ rooms: RoomRdo[]; total: number }> {
    const principal = (request as Request & { roomListingPrincipal?: string }).roomListingPrincipal;
    if (principal === telegramId && /^-?\d+$/.test(principal)) {
      return await this.roomService.getRooms(principal, dto);
    }
    const raw = request.headers['x-room-token'] || request.body?.roomToken;
    const token = Array.isArray(raw) ? raw[0] : raw;
    const claims = typeof token === 'string' && token.length <= 4096
      ? this.appService.verifyRoomToken(token)
      : undefined;
    // Guest identifiers can be selected when joining. A room guest token
    // proves access to that room, not a global identity for enumeration.
    if (!claims || claims.userId !== telegramId || !/^-?\d+$/.test(claims.userId)) {
      throw new ForbiddenException('Verified teacher identity required');
    }
    const room = await this.roomService.getRoom(claims.roomId);
    if (!room || room.teacher !== claims.userId) {
      throw new ForbiddenException('Verified room teacher required');
    }
    return await this.roomService.getRooms(telegramId, dto);
  }

  @ApiOperation({ summary: 'Edit an existing room' })
  @ApiResponse({ status: 200, type: RoomRdo })
  @ApiNotFoundResponse({
    example: new NotFoundException('Room not found').getResponse(),
  })
  @UseGuards(AuthRoomGuard)
  @Put('/:id')
  async editRoom(
    @Param('id') id: string,
    @Body() dto: EditRoomDto,
  ): Promise<RoomRdo> {
    return await this.roomService.editRoom(id, dto);
  }

  @ApiOperation({ summary: 'Delete a room' })
  @ApiResponse({ status: 200, example: { success: true } })
  @ApiNotFoundResponse({
    example: new NotFoundException('Room not found').getResponse(),
  })
  @UseGuards(AuthRoomGuard)
  @Delete('/')
  async deleteRoom(@Body() dto: DeleteRoomDto): Promise<{ success: boolean }> {
    console.log(dto);
    return await this.roomService.deleteRoom(dto.id, dto.telegramId);
  }
}
