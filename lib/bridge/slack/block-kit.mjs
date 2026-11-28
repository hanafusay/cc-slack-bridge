/**
 * block-kit.mjs — Block Kit blocks 構築（pure functions）
 *
 * 承認通知・ボタン状態更新など、Block Kit組み立てのロジックを集約。
 */

/**
 * 承認リクエストのBlock Kitブロックを構築する。
 *
 * @param {Object} opts
 * @param {string} opts.emoji - 通知先頭の絵文字
 * @param {string} opts.userName - メンションした人の名前
 * @param {string} opts.channelId - メンション元のチャンネルID
 * @param {string} opts.channelName - メンション元のチャンネル名
 * @param {string} opts.mentionContent - メンション本文（500文字まで）
 * @param {string} [opts.messageUrl] - 元メンションへ直接移動するSlack URL
 * @param {string} opts.approvalId - 承認リクエストID
 * @param {string} opts.mentionType - "assistant" or "owner"
 * @param {object} opts.approval - profile由来の承認画面文言
 * @returns {Array} Block Kit blocks
 */
export function buildApprovalBlocks({ emoji, userName, channelId, channelName, mentionContent, messageUrl, approvalId, mentionType, botDisplayName, approval }) {
  const target = mentionType === 'assistant' ? botDisplayName : '担当者';
  const sourceLink = messageUrl ? `\n<${messageUrl}|元スレッド>` : '';
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${emoji} *${userName}* が <#${channelId}|${channelName}> で${target}に${approval.mentionSuffix}${sourceLink}\n\n> ${mentionContent.slice(0, 500)}`,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: approval.approveButton },
          style: 'primary',
          action_id: 'assistant_approve',
          value: approvalId,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: approval.instructionButton },
          action_id: 'assistant_instruct',
          value: approvalId,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: mentionType === 'owner' ? approval.ownerRejectButton : approval.rejectButton },
          style: 'danger',
          action_id: 'assistant_reject',
          value: approvalId,
        },
      ],
    },
  ];
}

/**
 * actionsブロックを指定テキストのsectionブロックに差し替える。
 *
 * @param {Array} blocks - 元のBlocks
 * @param {string} text - 差し替えテキスト
 * @returns {Array} 新しいBlocks
 */
export function replaceActionsWithText(blocks, text) {
  return blocks.map(block => {
    if (block.type === 'actions') {
      return { type: 'section', text: { type: 'mrkdwn', text } };
    }
    return block;
  });
}

/**
 * プレビュー確認用のBlock Kitブロックを構築する。
 *
 * @param {Object} opts
 * @param {string} opts.previewText - botが生成した返信案
 * @param {string} opts.approvalId - 承認リクエストID
 * @param {object} opts.approval - profile由来の承認画面文言
 * @returns {Array} Block Kit blocks
 */
export function buildConfirmBlocks({ previewText, approvalId, approval }) {
  return [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: `${approval.draftTitle}\n\n${previewText.slice(0, 2800)}`,
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: approval.sendButton },
          style: 'primary',
          action_id: 'assistant_send',
          value: approvalId,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: approval.redoButton },
          action_id: 'assistant_redo',
          value: approvalId,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: approval.cancelButton },
          style: 'danger',
          action_id: 'assistant_cancel',
          value: approvalId,
        },
      ],
    },
  ];
}

/**
 * draft_createボタンのラベルを更新する。
 *
 * @param {Array} blocks - 元のBlocks
 * @param {string} actionValue - ボタンのvalue
 * @param {string} newLabel - 新しいラベル
 * @returns {Array} 新しいBlocks
 */
export function updateButtonState(blocks, actionValue, newLabel) {
  return blocks.map(block => {
    if (block.accessory?.action_id === 'draft_create' && block.accessory.value === actionValue) {
      return {
        ...block,
        accessory: {
          ...block.accessory,
          text: { type: 'plain_text', text: newLabel },
        },
      };
    }
    return block;
  });
}
