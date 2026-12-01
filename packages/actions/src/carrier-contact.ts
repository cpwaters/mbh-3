import type { JobCarrierContact, Member, Tenant, UserProfile } from '@mbh/domain';
import { membersCollection, tenantDoc, userProfileDoc } from '@mbh/paths';
import type { DocData, QueryResult, QuerySpec } from '@mbh/provider-interfaces';

// Reads a transaction or the store alike.
export interface ContactReader {
  get(path: string): Promise<DocData | null>;
  query(spec: QuerySpec): Promise<QueryResult[]>;
}

function nonBlank(s: string | undefined): string | undefined {
  const t = s?.trim();
  return t === undefined || t === '' ? undefined : t;
}

// The company's active owner, else an active dispatcher: who speaks for it.
async function companyLead(reader: ContactReader, tenantId: string): Promise<UserProfile | null> {
  for (const role of ['owner', 'dispatcher'] as const) {
    const rows = await reader.query({
      collection: membersCollection(tenantId),
      filters: [
        { field: 'role', op: '==', value: role },
        { field: 'status', op: '==', value: 'active' },
      ],
      limit: 1,
    });
    const member = rows[0]?.data as unknown as Member | undefined;
    if (member !== undefined) {
      return (await reader.get(userProfileDoc(member.actorId))) as unknown as UserProfile | null;
    }
  }
  return null;
}

// Who has the load and how to reach them (see JobCarrierContact).
export async function readCarrierContact(
  reader: ContactReader,
  carrierTenantId: string,
  driverActorId: string
): Promise<JobCarrierContact> {
  const [tenant, lead, driver] = await Promise.all([
    reader.get(tenantDoc(carrierTenantId)) as Promise<Tenant | null>,
    companyLead(reader, carrierTenantId),
    reader.get(userProfileDoc(driverActorId)) as Promise<UserProfile | null>,
  ]);
  const contact = lead?.companyContact;
  const contactName = nonBlank(contact?.name) ?? nonBlank(lead?.displayName);
  const phone = nonBlank(contact?.phone);
  const email = nonBlank(contact?.email) ?? nonBlank(lead?.email);
  const driverName = nonBlank(driver?.displayName);
  return {
    companyName: nonBlank(tenant?.name) ?? 'Carrier',
    ...(contactName ? { contactName } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(driverName ? { driverName } : {}),
  };
}
