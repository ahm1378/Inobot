// Granular Team Membership & Role Enforcement (`reader`, `writer`, `reviewer`, `publisher`, `project_owner`) (T110 · FR25, FR28 · A05, A18).
//
// Invariants (tasks.md T110 & constitution.md):
//   1. System / workspace `admin` or `owner` WITHOUT explicit project membership CANNOT view project code,
//      snapshots, diffs, or runs (`404 not_found` — "مدیر سامانه بدون عضویت کد را نبیند")!
//   2. Granular role matrix:
//        - `reader`: read run/code/diff/evidence ONLY; cannot edit, steer, review-approve, or publish.
//        - `writer`: read + create/steer runs + draft patch/branch; CANNOT approve production release.
//        - `reviewer`: read + submit review verdict (`review:write`); CANNOT edit code (`snapshot:write` / `run:create`)
//          and CANNOT approve release or spend/publish on behalf of the account owner ("بازبین نتواند به‌جای صاحب حساب انتشار را تأیید کند")!
//        - `publisher`: can approve project release ONLY with their own authorized publisher account or
//          project-scoped connector, NEVER using another user's personal account!

import { policyDenied } from './acl.mjs'

export function createTeamAccessManager(store, { policy, now = Date.now } = {}) {
  function inviteOrUpdateMember({
    actorUid,
    projectId,
    projectOwnerId,
    targetUid,
    role, // 'reader' | 'writer' | 'reviewer' | 'publisher'
  }) {
    // Verify `actorUid` is authenticated user principal:
    policy.authorize(policy.userPrincipal(actorUid), 'project:manage_members', {
      kind: 'project',
      id: projectId,
      ownerId: projectOwnerId,
      projectId,
    })
    return policy.grantProjectRole({
      actorUid,
      projectId,
      projectOwnerId,
      targetUid,
      role,
      now: now(),
    })
  }

  function authorizeCodeRead({ actorUid, projectId, projectOwnerId }) {
    // Workspace admin/owner who is NOT a member of `(projectId)` gets 404 here!
    return policy.authorize(policy.userPrincipal(actorUid), 'snapshot:read', {
      kind: 'snapshot',
      id: `code_${projectId}`,
      ownerId: projectOwnerId,
      projectId,
    })
  }

  function authorizeCodeWrite({ actorUid, projectId, projectOwnerId }) {
    return policy.authorize(policy.userPrincipal(actorUid), 'run:create', {
      kind: 'project',
      id: projectId,
      ownerId: projectOwnerId,
      projectId,
    })
  }

  function authorizeReviewDecision({ actorUid, projectId, projectOwnerId }) {
    return policy.authorize(policy.userPrincipal(actorUid), 'review:write', {
      kind: 'project',
      id: projectId,
      ownerId: projectOwnerId,
      projectId,
    })
  }

  function authorizeReleaseApproval({
    actorUid,
    projectId,
    projectOwnerId,
    publishingAccountOwnerId = null, // owner of the personal Git/cloud account used for release
    environment = 'production', // 'staging' | 'production'
  }) {
    const action = environment === 'staging' ? 'delivery:staging' : 'delivery:production'
    const auth = policy.authorize(policy.userPrincipal(actorUid), action, {
      kind: 'project',
      id: projectId,
      ownerId: projectOwnerId,
      projectId,
      accountOwnerId: publishingAccountOwnerId || actorUid,
    })

    if (publishingAccountOwnerId && publishingAccountOwnerId !== actorUid) {
      policyDenied('تأیید انتشار به نام یا با حساب شخصی کاربر دیگر مجاز نیست.')
    }
    return auth
  }

  return {
    inviteOrUpdateMember,
    authorizeCodeRead,
    authorizeCodeWrite,
    authorizeReviewDecision,
    authorizeReleaseApproval,
  }
}
