import { SESSION_COOKIE_NAME } from '@codetinder/api/github';
import * as Duration from 'effect/Duration';
import type * as Cookies from 'effect/http/Cookies';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import * as Redacted from 'effect/Redacted';
import { SESSION_LIFETIME } from '../services/sessions';

/** Out of scripts' reach, and never over plain HTTP except to a developer's own machine. */
const baseOptions = (origin: string) =>
  ({
    httpOnly: true,
    sameSite: 'lax',
    secure: !origin.startsWith('http://localhost'),
  }) satisfies Cookies.Cookie['options'];

/** Holds a sign-in between the visitor leaving for GitHub and coming back, once. */
export const SIGN_IN_COOKIE_NAME = 'codetinder_sign_in';
const SIGN_IN_PATH = '/auth/github';
const SIGN_IN_LIFETIME = Duration.minutes(10);

export const setSessionCookie = (origin: string, secret: Redacted.Redacted<string>) =>
  HttpServerResponse.setCookieUnsafe(SESSION_COOKIE_NAME, Redacted.value(secret), {
    ...baseOptions(origin),
    path: '/',
    maxAge: SESSION_LIFETIME,
  });

export const clearSessionCookie = (origin: string) =>
  HttpServerResponse.expireCookieUnsafe(SESSION_COOKIE_NAME, {
    ...baseOptions(origin),
    path: '/',
  });

export const setSignInCookie = (origin: string, value: string) =>
  HttpServerResponse.setCookieUnsafe(SIGN_IN_COOKIE_NAME, value, {
    ...baseOptions(origin),
    path: SIGN_IN_PATH,
    maxAge: SIGN_IN_LIFETIME,
  });

export const clearSignInCookie = (origin: string) =>
  HttpServerResponse.expireCookieUnsafe(SIGN_IN_COOKIE_NAME, {
    ...baseOptions(origin),
    path: SIGN_IN_PATH,
  });
