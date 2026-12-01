import { z } from 'zod';
import {
  AppError,
  cleanUsername,
  usernameKey,
  validateAdrCertificate,
  validateProfileInput,
  validateUsername,
  type UserProfile,
} from '@mbh/domain';
import { userProfileDoc, usernameDoc } from '@mbh/paths';
import type { DocData } from '@mbh/provider-interfaces';
import type { ActionHandler } from '../context.js';
import { zodParse } from '../parse.js';

// A user edits their OWN account profile. No tenant membership is required —
// the record is keyed by the actor. `set` upserts, so the first save creates
// it. Mirrors the mbh-2 prototype's rich profile.
const addressSchema = z.object({
  street: z.string(),
  town: z.string(),
  city: z.string(),
  postcode: z.string(),
});
const contactSchema = z.object({
  name: z.string(),
  email: z.string(),
  phone: z.string(),
});
const paymentTypeSchema = z.object({
  invoiced: z.boolean(),
  instantPayment: z.boolean(),
});

const updateProfileSchema = z.object({
  username: z.string(),
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string(),
  dateOfBirth: z.string(),
  companyName: z.string(),
  companyRegistrationNumber: z.string(),
  companyAddress: addressSchema,
  companyContact: contactSchema,
  vatNumber: z.string(),
  drivingLicenseNumber: z.string(),
  // The driver's ADR certificate: an object sets it, null removes it, and
  // leaving it out keeps whatever is stored (so an older client that doesn't
  // know the field can't wipe it).
  adrCertificate: z.object({ number: z.string(), expiresOn: z.string() }).nullable().optional(),
  // Retired from the form: the count shown is the company's fleet. Left out,
  // the stored value is kept.
  quantityOfVehicles: z.number().int().nonnegative().optional(),
  paymentType: paymentTypeSchema,
  image: z.string(),
});

export type UpdateProfilePayload = z.infer<typeof updateProfileSchema>;

export interface UpdateProfileResult extends DocData {
  actorId: string;
}

export const updateProfileHandler: ActionHandler<UpdateProfilePayload, UpdateProfileResult> = {
  type: 'updateProfile',
  idempotent: true,
  parse: zodParse(updateProfileSchema),
  async execute(tx, ctx, payload) {
    const check = validateProfileInput({
      firstName: payload.firstName,
      lastName: payload.lastName,
      email: payload.email,
    });
    if (!check.ok) {
      throw new AppError('invalid-payload', check.message, { field: check.field });
    }

    // Preserve any system-assigned rating across profile edits.
    const existing = (await tx.get(userProfileDoc(ctx.actorId))) as UserProfile | null;
    const rating = existing?.rating ?? 0;

    // No two people may hold the same username (see user-profile.ts). A new
    // name must have the set shape; one kept from before need not. Either
    // way the claim is checked, so a name two people shared before this rule
    // goes to whoever saves it first, and the other is asked to choose.
    const username = cleanUsername(payload.username);
    const key = usernameKey(username);
    const oldKey = usernameKey(existing?.username ?? '');
    if (key !== oldKey) {
      const shape = validateUsername(username);
      if (!shape.ok) throw new AppError('invalid-payload', shape.message, { field: shape.field });
    }
    const claim = key === '' ? null : await tx.get(usernameDoc(key));
    if (claim !== null && claim.actorId !== ctx.actorId) {
      throw new AppError('conflict', `The username @${username} is taken. Choose another.`, {
        field: 'username',
        recoverable: false,
      });
    }
    const oldClaim = oldKey !== '' && oldKey !== key ? await tx.get(usernameDoc(oldKey)) : null;

    let adrCertificate = existing?.adrCertificate;
    if (payload.adrCertificate === null) {
      adrCertificate = undefined;
    } else if (payload.adrCertificate !== undefined) {
      const adr = { number: payload.adrCertificate.number.trim(), expiresOn: payload.adrCertificate.expiresOn };
      const adrCheck = validateAdrCertificate(adr);
      if (!adrCheck.ok) {
        throw new AppError('invalid-payload', adrCheck.message, { field: adrCheck.field });
      }
      adrCertificate = adr;
    }

    const firstName = payload.firstName.trim();
    const lastName = payload.lastName.trim();
    const profile: UserProfile = {
      actorId: ctx.actorId,
      username,
      firstName,
      lastName,
      email: payload.email.trim(),
      dateOfBirth: payload.dateOfBirth,
      companyName: payload.companyName.trim(),
      companyRegistrationNumber: payload.companyRegistrationNumber.trim(),
      companyAddress: payload.companyAddress,
      companyContact: payload.companyContact,
      vatNumber: payload.vatNumber.trim(),
      drivingLicenseNumber: payload.drivingLicenseNumber.trim(),
      ...(adrCertificate !== undefined ? { adrCertificate } : {}),
      quantityOfVehicles: payload.quantityOfVehicles ?? existing?.quantityOfVehicles ?? 0,
      paymentType: payload.paymentType,
      rating,
      image: payload.image.trim(),
      displayName: `${firstName} ${lastName}`.trim(),
      updatedAt: ctx.now,
    };
    tx.write({ kind: 'set', path: userProfileDoc(ctx.actorId), data: { ...profile } });
    if (key !== '' && claim === null) {
      tx.write({
        kind: 'set',
        path: usernameDoc(key),
        data: { usernameKey: key, username, actorId: ctx.actorId, claimedAt: ctx.now },
      });
    }
    // Free the old name, if it was this person's.
    if (oldClaim !== null && oldClaim.actorId === ctx.actorId) {
      tx.write({ kind: 'delete', path: usernameDoc(oldKey) });
    }

    return { result: { actorId: ctx.actorId }, auditDetail: { actorId: ctx.actorId } };
  },
};

// The driver's ADR certificate on its own, so the profile page can add,
// renew or remove it without resending the whole profile. An object sets it;
// null removes it. Needs a saved profile to hang it on: the name and email
// there are what the back office checks it against.
const setAdrCertificateSchema = z.object({
  adrCertificate: z.object({ number: z.string(), expiresOn: z.string() }).nullable(),
});

export type SetAdrCertificatePayload = z.infer<typeof setAdrCertificateSchema>;

export const setAdrCertificateHandler: ActionHandler<SetAdrCertificatePayload, UpdateProfileResult> = {
  type: 'setAdrCertificate',
  idempotent: true,
  parse: zodParse(setAdrCertificateSchema),
  async execute(tx, ctx, payload) {
    const existing = (await tx.get(userProfileDoc(ctx.actorId))) as UserProfile | null;
    if (existing === null) {
      throw new AppError('conflict', 'Fill in your profile first, then add your ADR certificate.', {
        recoverable: false,
      });
    }

    let next: UserProfile = { ...existing, updatedAt: ctx.now };
    delete next.adrCertificate;
    if (payload.adrCertificate !== null) {
      const adr = { number: payload.adrCertificate.number.trim(), expiresOn: payload.adrCertificate.expiresOn };
      const check = validateAdrCertificate(adr);
      if (!check.ok) {
        throw new AppError('invalid-payload', check.message, { field: check.field });
      }
      next = { ...next, adrCertificate: adr };
    }
    tx.write({ kind: 'set', path: userProfileDoc(ctx.actorId), data: { ...next } });

    return {
      result: { actorId: ctx.actorId },
      auditDetail: {
        actorId: ctx.actorId,
        ...(next.adrCertificate !== undefined
          ? { adrCertificateNumber: next.adrCertificate.number, expiresOn: next.adrCertificate.expiresOn }
          : { removed: true }),
      },
    };
  },
};
