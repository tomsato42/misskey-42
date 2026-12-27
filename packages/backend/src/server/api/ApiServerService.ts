/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { Inject, Injectable } from '@nestjs/common';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import { ModuleRef } from '@nestjs/core';
import type { Config } from '@/config.js';
import type { InstancesRepository, AccessTokensRepository } from '@/models/_.js';
import { DI } from '@/di-symbols.js';
import { UserEntityService } from '@/core/entities/UserEntityService.js';
import { bindThis } from '@/decorators.js';
import { endpointRegistry, type EndpointHandler, type RegisteredEndpoint } from './endpoint-registry.js';
import type { IEndpoint } from './endpoints.js';
import { ApiCallService } from './ApiCallService.js';
import { SignupApiService } from './SignupApiService.js';
import { SigninApiService } from './SigninApiService.js';
import { SigninWithPasskeyApiService } from './SigninWithPasskeyApiService.js';
import { IntraAuthApiService } from './IntraAuthApiService.js';
import { MediaSessionApiService } from './MediaSessionApiService.js';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { FastifyInstance, FastifyPluginOptions, FastifyRequest } from 'fastify';

const MULTIPART_MAX_FIELDS = 16;
const MULTIPART_MAX_FIELD_SIZE = 16 * 1024;

function createLazyEndpoint(moduleRef: ModuleRef, { name, meta, params, handler }: RegisteredEndpoint) {
	let initializing: Promise<EndpointHandler> | undefined;
	const endpoint: IEndpoint & EndpointHandler = {
		name,
		meta,
		params,
		async exec(...args) {
			// 認証・権限チェック後の初回実行でのみ生成し、同時リクエストでは初期化を共有する
			initializing ??= moduleRef.create(handler).catch(err => {
				initializing = undefined;
				throw err;
			});
			const instance = await initializing;
			// 以降は初期化用の Promise を保持せず、直接実行する
			endpoint.exec = instance.exec;
			return instance.exec(...args);
		},
	};
	return endpoint;
}

@Injectable()
export class ApiServerService {
	constructor(
		private moduleRef: ModuleRef,

		@Inject(DI.config)
		private config: Config,

		@Inject(DI.instancesRepository)
		private instancesRepository: InstancesRepository,

		@Inject(DI.accessTokensRepository)
		private accessTokensRepository: AccessTokensRepository,

		private userEntityService: UserEntityService,
		private apiCallService: ApiCallService,
		private signupApiService: SignupApiService,
		private signinApiService: SigninApiService,
		private signinWithPasskeyApiService: SigninWithPasskeyApiService,
		private intraAuthApiService: IntraAuthApiService,
		private mediaSessionApiService: MediaSessionApiService,
	) {
		//this.createServer = this.createServer.bind(this);
	}

	@bindThis
	public createServer(fastify: FastifyInstance, options: FastifyPluginOptions, done: (err?: Error) => void) {
		fastify.register(cors, {
			origin: '*',
		});

		fastify.register(multipart, {
			limits: {
				fileSize: this.config.maxFileSize,
				files: 1,
				fields: MULTIPART_MAX_FIELDS,
				fieldSize: MULTIPART_MAX_FIELD_SIZE,
				parts: MULTIPART_MAX_FIELDS + 1,
			},
		});

		// Prevent cache
		fastify.addHook('onRequest', (request, reply, done) => {
			reply.header('Cache-Control', 'private, max-age=0, must-revalidate');
			done();
		});

		fastify.post<{
			Body: {
				username: string;
				password: string;
				host?: string;
				invitationCode?: string;
				emailAddress?: string;
				'hcaptcha-response'?: string;
				'g-recaptcha-response'?: string;
				'turnstile-response'?: string;
				'm-captcha-response'?: string;
				'testcaptcha-response'?: string;
			}
		}>('/signup', (request, reply) => this.signupApiService.signup(request, reply));

		fastify.post<{
			Body: {
				username: string;
				password?: string;
				token?: string;
				credential?: AuthenticationResponseJSON;
				'hcaptcha-response'?: string;
				'g-recaptcha-response'?: string;
				'turnstile-response'?: string;
				'm-captcha-response'?: string;
				'testcaptcha-response'?: string;
			};
		}>('/signin-flow', (request, reply) => this.signinApiService.signin(request, reply));

		fastify.post<{
			Body: {
				credential?: AuthenticationResponseJSON;
				context?: string;
			};
		}>('/signin-with-passkey', (request, reply) => this.signinWithPasskeyApiService.signin(request, reply));

		fastify.post<{ Body: { code: string; } }>('/signup-pending', (request, reply) => this.signupApiService.signupPending(request, reply));

		// 42 intra の OAuth2 ログイン。連携が無効なら登録せず、upstream と同じく 404 にする
		if (this.config.intra != null) {
			fastify.get<{
				Querystring: { reauth?: string; ref?: string; };
			}>('/intra/authorize', (request, reply) => this.intraAuthApiService.authorize(request, reply));

			fastify.get<{
				Querystring: { code?: string; state?: string; };
			}>('/intra/callback', (request, reply) => this.intraAuthApiService.callback(request, reply));

			fastify.post<{
				Body: { code?: string; } | undefined;
			}>('/intra/exchange', (request, reply) => this.intraAuthApiService.exchange(request, reply));

			// 管理者が発行したパスキーの登録リンク (42 にログインできない人のため)
			fastify.post<{
				Body: { token?: string; } | undefined;
			}>('/intra/passkey-setup/options', (request, reply) => this.intraAuthApiService.passkeySetupOptions(request, reply));

			fastify.post<{
				Body: { token?: string; name?: string; credential?: unknown; } | undefined;
			}>('/intra/passkey-setup/complete', (request, reply) => this.intraAuthApiService.passkeySetupComplete(request, reply));
		}

		// 画像・添付ファイルを見るための Cookie。mediaGate が無効なら登録せず、upstream と同じく 404 にする
		if (this.config.mediaGate != null) {
			fastify.post<{
				Body: { i?: unknown; } | undefined;
			}>('/media-session', (request, reply) => this.mediaSessionApiService.issue(request, reply));

			fastify.post('/media-session/clear', (request, reply) => this.mediaSessionApiService.clear(request, reply));
		}

		// 42 intra 連携が有効なときは連合しないので、既知のサーバーの一覧も出さない (下の /* で 404 になる)
		if (this.config.intra == null) {
			fastify.get('/v1/instance/peers', async (request, reply) => {
				const instances = await this.instancesRepository.find({
					select: { host: true },
					where: {
						suspensionState: 'none',
					},
				});

				return instances.map(instance => instance.host);
			});
		}

		fastify.post<{ Params: { session: string; } }>('/miauth/:session/check', async (request, reply) => {
			const token = await this.accessTokensRepository.findOneBy({
				session: request.params.session,
			});

			if (token && token.session != null && !token.fetched) {
				this.accessTokensRepository.update(token.id, {
					fetched: true,
				});

				return {
					ok: true,
					token: token.token,
					user: await this.userEntityService.pack(token.userId, null, { schema: 'UserDetailedNotMe' }),
				};
			} else {
				return {
					ok: false,
				};
			}
		});

		fastify.route({
			method: ['GET', 'POST'],
			url: '/clear-browser-cache',
			handler: (request, reply) => {
				if (['GET', 'POST'].includes(request.method)) {
					reply.header('Clear-Site-Data', '"cache", "prefetchCache", "prerenderCache", "executionContexts"');
					reply.code(204);
					reply.send();
				} else {
					reply.code(405);
					reply.send();
				}
			},
		});

		// エンドポイントごとにFastifyのGET・HEAD・POSTルートを保持しないよう、名前で振り分ける
		const endpointsByName = new Map(endpointRegistry.map(endpoint => [
			endpoint.name, createLazyEndpoint(this.moduleRef, endpoint),
		]));

		const getEndpoint = (request: FastifyRequest) => {
			// ワイルドカードは %2F もデコードするため、従来の固定ルートと同じくパス区切りとして扱わない
			if (/^[^?]*%2f/i.test(request.url)) return undefined;
			return endpointsByName.get((request.params as { '*': string })['*']);
		};

		fastify.route<{
			Body: Record<string, unknown>,
			Querystring: Record<string, unknown>,
		}>({
			method: ['GET', 'POST'],
			url: '/*',
			bodyLimit: 1024 * 1024,
			config: {
				getAccessLogRoute: request => {
					const endpoint = getEndpoint(request);
					return endpoint && fastify.prefix + '/' + endpoint.name;
				},
			},
			handler: async (request, reply) => {
				const endpoint = getEndpoint(request);
				if (!endpoint) {
					// ClientServerServiceのHTMLへフォールバックさせない
					return reply.code(404).send({
						error: {
							message: 'Unknown API endpoint.',
							code: 'UNKNOWN_API_ENDPOINT',
							id: '2ca3b769-540a-4f08-9dd5-b5a825b6d0f1',
							kind: 'client',
						},
					});
				}

				if (request.method === 'GET' && !endpoint.meta.allowGet) {
					return reply.code(405).send();
				}

				// Await so that any error can automatically be translated to HTTP 500
				if (endpoint.meta.requireFile) {
					await this.apiCallService.handleMultipartRequest(endpoint, request, reply);
				} else {
					await this.apiCallService.handleRequest(endpoint, request, reply);
				}
				return reply;
			},
		});

		done();
	}
}
