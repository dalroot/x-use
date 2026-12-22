const test = require('node:test');
const assert = require('node:assert/strict');

const {
  getNotificationBadgeCounts,
  getNotificationsTimeline,
  parseNotificationBadgeCounts,
  parseNotificationsTimeline
} = require('../src/operations/notifications');
const { DEFAULT_QUERY_IDS } = require('../src/constants');

function fakeClient(responseJson) {
  const calls = [];
  return {
    calls,
    queryIds: { ...DEFAULT_QUERY_IDS },
    _getHeaders: async () => ({ authorization: 'Bearer FAKE', cookie: 'auth_token=FAKE; ct0=FAKE' }),
    _getApiGraphQL: async (fullPath, headers, operationName) => {
      calls.push({ fullPath, headers, operationName });
      return { statusCode: 200, headers: {}, body: JSON.stringify(responseJson) };
    },
    _parseGraphQL: async (res) => JSON.parse(res.body)
  };
}

function variablesOf(call) {
  return JSON.parse(decodeURIComponent(call.fullPath.split('variables=')[1]));
}

test('getNotificationBadgeCounts polls fetchNotificationBadgeCountsQuery and parses badge_counts', async () => {
  const client = fakeClient({
    data: {
      viewer_v2: {
        user_results: {
          result: {
            badge_counts: {
              ntab_unread_count: 3,
              xchat_unread_count: 1,
              grok_bot_unread_count: 0,
              grok_bot_primary_unread_count: 2
            }
          }
        }
      }
    }
  });

  const counts = await getNotificationBadgeCounts(client);
  assert.deepEqual(counts, {
    ntabUnreadCount: 3,
    xchatUnreadCount: 1,
    grokBotUnreadCount: 0,
    grokBotPrimaryUnreadCount: 2
  });
  assert.equal(client.calls.length, 1);
  assert.match(
    client.calls[0].fullPath,
    /^\/graphql\/44jSdcLLVhIoTe3bkLZ_zA\/fetchNotificationBadgeCountsQuery\?variables=/
  );
  assert.equal(client.calls[0].headers['x-twitter-polling'], 'true');
  assert.equal(client.calls[0].operationName, 'fetchNotificationBadgeCountsQuery');
  const vars = variablesOf(client.calls[0]);
  assert.equal(
    vars.__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider,
    true
  );
});

test('parseNotificationBadgeCounts falls back to 0 for missing or malformed fields', () => {
  assert.deepEqual(parseNotificationBadgeCounts({ data: {} }), {
    ntabUnreadCount: 0,
    xchatUnreadCount: 0,
    grokBotUnreadCount: 0,
    grokBotPrimaryUnreadCount: 0
  });
  assert.deepEqual(
    parseNotificationBadgeCounts({
      data: {
        viewer_v2: {
          user_results: { result: { badge_counts: { ntab_unread_count: '4', xchat_unread_count: -1 } } }
        }
      }
    }),
    {
      ntabUnreadCount: 4,
      xchatUnreadCount: 0,
      grokBotUnreadCount: 0,
      grokBotPrimaryUnreadCount: 0
    }
  );
});

function mentionTweet(id, text, screenName) {
  return {
    __typename: 'Tweet',
    rest_id: id,
    core: { user_results: { result: { core: { name: screenName, screen_name: screenName } } } },
    details: { full_text: text, created_at_ms: 1796408198000 },
    counts: { favorite_count: 0, retweet_count: 0, reply_count: 0, quote_count: 0 }
  };
}

function timelineJson() {
  return {
    data: {
      viewer_v2: {
        user_results: {
          result: {
            notification_timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        entryId: 'notification-1',
                        content: {
                          itemContent: {
                            __typename: 'TimelineNotification',
                            rich_message: { text: 'alice mentioned you' },
                            tweet_results: { result: mentionTweet('111', '@me hi', 'alice') }
                          }
                        }
                      },
                      {
                        entryId: 'group-1',
                        content: {
                          __typename: 'TimelineTimelineModule',
                          items: [
                            {
                              entryId: 'notification-2',
                              item: {
                                itemContent: {
                                  __typename: 'TimelineNotification',
                                  message: { text: 'bob liked your post' }
                                }
                              }
                            },
                            {
                              item: {
                                content: {
                                  __typename: 'TimelineNotification',
                                  rich_message: { text: 'carol mentioned you' },
                                  tweet_results: {
                                    result: mentionTweet('222', '@me hello', 'carol')
                                  }
                                }
                              }
                            }
                          ]
                        }
                      },
                      {
                        entryId: 'cursor-bottom',
                        content: {
                          __typename: 'TimelineTimelineCursor',
                          cursor_type: 'Bottom',
                          value: 'BOTTOM_CURSOR'
                        }
                      }
                    ]
                  }
                ]
              }
            }
          }
        }
      }
    }
  };
}

test('getNotificationsTimeline defaults to Mentions/20, parses direct + grouped entries and Bottom cursor', async () => {
  const client = fakeClient(timelineJson());
  const page = await getNotificationsTimeline(client);

  assert.equal(page.timelineType, 'Mentions');
  assert.equal(page.nextCursor, 'BOTTOM_CURSOR');
  assert.equal(page.items.length, 3);
  assert.deepEqual(
    page.items.map((i) => i.id),
    ['notification-1', 'notification-2', '222']
  );
  assert.equal(page.items[0].type, 'TimelineNotification');
  assert.equal(page.items[0].message, 'alice mentioned you');
  assert.equal(page.items[0].tweet.id, '111');
  assert.equal(page.items[0].tweet.screenName, 'alice');
  assert.equal(page.items[0].tweet.url, 'https://x.com/alice/status/111');
  assert.equal(page.items[1].message, 'bob liked your post');
  assert.equal(page.items[1].tweet, null);
  assert.equal(page.items[2].tweet.id, '222');

  assert.match(
    client.calls[0].fullPath,
    /^\/graphql\/x5V1Pw-bMLJT_rfl7sYFlA\/NotificationsTimeline\?variables=/
  );
  const vars = variablesOf(client.calls[0]);
  assert.equal(vars.timelineType, 'Mentions');
  assert.equal(vars.count, 20);
  assert.equal(vars.cursor, null);
});

test('getNotificationsTimeline validates timelineType and count before any request', async () => {
  const client = fakeClient(timelineJson());
  await assert.rejects(
    () => getNotificationsTimeline(client, { timelineType: 'Verified' }),
    /Invalid timelineType "Verified".*All, Priority, Mentions/
  );
  await assert.rejects(() => getNotificationsTimeline(client, { count: 0 }), /Invalid count/);
  assert.equal(client.calls.length, 0);

  const page = await getNotificationsTimeline(client, {
    timelineType: 'Priority',
    count: 5,
    cursor: 'BOTTOM_CURSOR'
  });
  assert.equal(page.timelineType, 'Priority');
  const vars = variablesOf(client.calls[0]);
  assert.equal(vars.timelineType, 'Priority');
  assert.equal(vars.count, 5);
  assert.equal(vars.cursor, 'BOTTOM_CURSOR');
});

test('parseNotificationsTimeline tolerates an empty/missing timeline', () => {
  assert.deepEqual(parseNotificationsTimeline({ data: {} }, 'All'), {
    items: [],
    nextCursor: null,
    timelineType: 'All',
    cursors: []
  });
});
