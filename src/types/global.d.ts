import { Redis } from 'ioredis';
import type { IUser } from '../models/user.js';
import type { IApplication, OauthRequest } from './CustomRequest.js';

// Extend the Express Application interface
declare global {
	namespace Express {
		// You must use an interface declaration merging approach
		// to add properties to the existing Express Application interface.
		export interface Application {
			/**
			 * The Redis client instance connected to the application.
			 */
			redis: Redis;
			// Add any other custom properties here, e.g.:
			// customConfig: Record<string, any>;
		}

		export interface Request {
			user?: IUser;
			oauth?: OauthRequest;
			internal?: boolean;
			application?: IApplication | null;
		}
	}
}
