import monoid_server/auth

pub fn forge() {
  // MUST fail compilation: OrgScope is opaque and cannot be constructed outside auth.
  auth.OrgScope("org_forged", "evil")
}
