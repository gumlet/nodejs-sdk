// File generated from our OpenAPI spec by Scalar. See README.md for details.

import { APIResource } from '../resource';
import { APIPromise } from '../api-promise';
import type { RequestOptions } from '../internal/request-options';
import { multipartFormRequestOptions } from '../internal/uploads';
import { path as __scalarPath } from '../internal/utils/path';
import type { Uploadable } from '../core/uploads';

export class ChannelViewers extends APIResource {
  /**
   * Invite one or more viewers to a members-only channel.
   *
   * @param {string} videoWorkspaceID - Gumlet workspace ID. You can get it on Gumlet dashboard or retrieve it using list workspace API.
   * @param {ChannelViewerInviteParams} body - The request body to send.
   * @param {RequestOptions} [options] - Options to apply to the request, such as headers and an abort signal.
   * @returns {APIPromise<ChannelViewerInviteResponse>} 200
   *
   * @example
   * ```ts
   * const channelViewer = await client.channelViewers.invite('videoWorkspaceId', {
   *   users: [
   *     { email: 'test@gumlet.com', name: 'Test User-0' },
   *     { email: 'test+1@gumlet.com', name: 'Test User-1' },
   *     { email: 'test+2@gumlet.com', name: 'Test User-2' },
   *   ],
   * });
   * ```
   */
  invite(
    videoWorkspaceID: string,
    body: ChannelViewerInviteParams,
    options?: RequestOptions,
  ): APIPromise<ChannelViewerInviteResponse> {
    return this._client.post(__scalarPath`/channel/${videoWorkspaceID}/viewers/invite`, { body, ...options });
  }

  /**
   * Remove one or more viewers from a channel by email address.
   *
   * @param {string} videoWorkspaceID - Gumlet workspace ID. You can get it on Gumlet dashboard or retrieve it using list workspace API.
   * @param {ChannelViewerRemoveParams} body - The request body to send.
   * @param {RequestOptions} [options] - Options to apply to the request, such as headers and an abort signal.
   * @returns {APIPromise<ChannelViewerRemoveResponse>} 200
   *
   * @example
   * ```ts
   * const channelViewer = await client.channelViewers.remove('videoWorkspaceId', {
   *   emails: ['test@gumlet.com', 'test+2@gumlet.com'],
   * });
   * ```
   */
  remove(
    videoWorkspaceID: string,
    body: ChannelViewerRemoveParams,
    options?: RequestOptions,
  ): APIPromise<ChannelViewerRemoveResponse> {
    return this._client.post(__scalarPath`/channel/${videoWorkspaceID}/viewers/remove`, { body, ...options });
  }

  /**
   * Invite viewers to a channel by uploading a CSV file.
   *
   * @param {string} videoWorkspaceID - Gumlet workspace ID. You can get it on Gumlet dashboard or retrieve it using list workspace API.
   * @param {ChannelViewerInviteCsvParams} body - The request body to send.
   * @param {RequestOptions} [options] - Options to apply to the request, such as headers and an abort signal.
   * @returns {APIPromise<ChannelViewerInviteCsvResponse>} 200
   *
   * @example
   * ```ts
   * const channelViewer = await client.channelViewers.inviteCsv('videoWorkspaceId', {
   *   viewers_csv: new File(['viewers.csv'], 'viewers.csv'),
   * });
   * ```
   */
  inviteCsv(
    videoWorkspaceID: string,
    body: ChannelViewerInviteCsvParams,
    options?: RequestOptions,
  ): APIPromise<ChannelViewerInviteCsvResponse> {
    return this._client.post(
      __scalarPath`/channel/${videoWorkspaceID}/viewers/invite/csv`,
      multipartFormRequestOptions({ body, ...options }, this._client),
    );
  }

  /**
   * List all channel subscribers.
   *
   * Pagination uses `page_number` / `page_size`. Use `next_page_token` for cursor-based pagination.
   *
   * @param {string} workspaceID - Gumlet workspace ID. You can get it on Gumlet dashboard or retrieve it using list workspace API.
   * @param {ChannelViewerListSubscribersParams} [query] - The parameters to send with the request.
   * @param {RequestOptions} [options] - Options to apply to the request, such as headers and an abort signal.
   * @returns {APIPromise<ChannelViewerListSubscribersResponse>} Successful response
   *
   * @example
   * ```ts
   * const channelViewer = await client.channelViewers.listSubscribers('workspaceId', {
   *   page_number: 1,
   *   page_size: 20,
   * });
   * ```
   */
  listSubscribers(
    workspaceID: string,
    query: ChannelViewerListSubscribersParams | null | undefined = {},
    options?: RequestOptions,
  ): APIPromise<ChannelViewerListSubscribersResponse> {
    return this._client.get(__scalarPath`/channel/${workspaceID}/viewers`, { query, ...options });
  }
}

export interface ChannelViewerInviteParams {
  /**
   * List of viewers to invite. A maximum of 200 viewers can be invited in one request.
   * @minItems 1
   * @maxItems 200
   */
  users: Array<ChannelViewerInviteParams.User>;
}

export namespace ChannelViewerInviteParams {
  export interface User {
    /**
     * Viewer email address.
     * @format email
     */
    email: string;
    /**
     * Viewer display name.
     * @minLength 1
     * @maxLength 100
     */
    name: string;
  }
}

export interface ChannelViewerInviteResponse {
  success?: boolean;
}

export interface ChannelViewerRemoveParams {
  /**
   * Email addresses of viewers to remove. A maximum of 200 viewers can be removed in one request.
   * @maxItems 200
   */
  emails: Array<string>;
}

export interface ChannelViewerRemoveResponse {
  success?: boolean;
}

export interface ChannelViewerInviteCsvParams {
  /**
   * CSV file containing viewer rows. Required columns: email, name. Maximum 500 viewers.
   * @format binary
   */
  viewers_csv: Uploadable;
}

export interface ChannelViewerInviteCsvResponse {
  success?: boolean;
}

export interface ChannelViewerListSubscribersParams {
  /**
   * Page number to retrieve. Starts at `1`.
   * @default 1
   * @minimum 1
   */
  page_number?: number;
  /**
   * Number of items to return per page. **Default: `20`**. **Maximum: `100`**.
   * @minimum 1
   * @maximum 100
   */
  page_size?: number;
  /**
   * Cursor for the next page. Pass the `next_page_token` value returned in the previous response.
   * @pattern ^[a-fA-F0-9]{24}$
   */
  next_page_token?: string;
}

export interface ChannelViewerListSubscribersResponse {
  /**
   * Details about subscribers
   */
  subscriptions: Array<ChannelViewerListSubscribersResponse.Subscription>;
  /**
   * Number of total subscribers
   */
  total_count: number;
  /**
   * Cursor for the next page when more results exist. Empty string when there is no next page.
   */
  next_page_token?: string;
  /**
   * Page size used for this response when it differs from the default.
   */
  page_size?: number;
}

export namespace ChannelViewerListSubscribersResponse {
  export interface Subscription {
    /**
     * Subscriber ID
     */
    id: string;
    /**
     * Email ID of the subscriber
     * @format email
     */
    email: string;
    /**
     * Name of the subscriber
     */
    name: string;
    /**
     * Current status of the subscriber
     */
    status: string;
    /**
     * Title of channel
     */
    channel_title: string;
    /**
     * ISO 8601 timestamp of the invitation time
     */
    invited_at?: string;
    /**
     * User ID of the user who invited this subscriber
     */
    invited_by?: string;
    /**
     * URL of the invitation from where the person can accept the invite.
     */
    invitation_link?: string;
  }
}
export declare namespace ChannelViewers {
  export {
    type ChannelViewerInviteResponse as ChannelViewerInviteResponse,
    type ChannelViewerRemoveResponse as ChannelViewerRemoveResponse,
    type ChannelViewerInviteCsvResponse as ChannelViewerInviteCsvResponse,
    type ChannelViewerListSubscribersResponse as ChannelViewerListSubscribersResponse,
    type ChannelViewerInviteParams as ChannelViewerInviteParams,
    type ChannelViewerRemoveParams as ChannelViewerRemoveParams,
    type ChannelViewerInviteCsvParams as ChannelViewerInviteCsvParams,
    type ChannelViewerListSubscribersParams as ChannelViewerListSubscribersParams,
  };
}
