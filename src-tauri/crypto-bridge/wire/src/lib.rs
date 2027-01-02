//! The boundary between the crypto engine (in the page) and its storage
//! (native). `BridgeStore` is a `CryptoStore` that turns each call into bytes
//! for a `Transport`; `serve` answers those bytes from any real `CryptoStore`.
//!
//! Both ends are built from this crate, but not at the same time: the page's
//! is in the crypto package, the native one in the app. Every request opens
//! with `BUILD`, and `serve` refuses one from any other build.
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fmt,
    sync::RwLock,
};

use async_trait::async_trait;
use matrix_sdk_common::{AsyncTraitDeps, cross_process_lock::CrossProcessLockGeneration};
use matrix_sdk_crypto::{
    DeviceData, GossipRequest, SecretInfo, UserIdentityData,
    olm::*,
    store::{CryptoStore, CryptoStoreError, types::*},
    types::DeviceKeys,
    vodozemac::Curve25519PublicKey,
};
use ruma::{
    DeviceId, OwnedDeviceId, OwnedRoomId, OwnedUserId, RoomId, TransactionId, UserId,
    events::secret::request::SecretName,
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use zeroize::Zeroizing;

#[derive(Debug, thiserror::Error)]
pub enum BridgeError {
    #[error("bridge transport: {0}")]
    Transport(String),
    #[error("native store: {0}")]
    Remote(String),
    #[error("bridge encoding: {0}")]
    Codec(String),
    #[error(transparent)]
    Store(#[from] CryptoStoreError),
}
impl From<BridgeError> for CryptoStoreError {
    fn from(e: BridgeError) -> Self {
        match e {
            BridgeError::Store(e) => e,
            e => CryptoStoreError::backend(e),
        }
    }
}
type Result<T, E = BridgeError> = std::result::Result<T, E>;

/// Which source this was built from: this file, the manifest, which pins the
/// SDK's version exactly, and what the package is made of besides. What's sent
/// is the SDK's own data, so another version of it could read it wrongly
/// without an error.
pub const BUILD: [u8; 8] = {
    let mut hash = 0xcbf2_9ce4_8422_2325;
    hash = fnv(include_bytes!("lib.rs"), hash);
    hash = fnv(include_bytes!("../Cargo.toml"), hash);
    hash = fnv(include_bytes!("../../source.json"), hash);
    hash = fnv(include_bytes!("../../crypto-wasm.patch"), hash);
    hash.to_le_bytes()
};

const fn fnv(bytes: &[u8], mut hash: u64) -> u64 {
    let mut i = 0;
    while i < bytes.len() {
        hash = (hash ^ bytes[i] as u64).wrapping_mul(0x0100_0000_01b3);
        i += 1;
    }
    hash
}

fn enc<T: Serialize>(v: &T) -> Result<Vec<u8>> {
    serde_json::to_vec(v).map_err(|e| BridgeError::Codec(e.to_string()))
}
fn dec<T: DeserializeOwned>(b: &[u8]) -> Result<T> {
    serde_json::from_slice(b).map_err(|e| BridgeError::Codec(e.to_string()))
}
fn codec(e: impl fmt::Display) -> BridgeError {
    BridgeError::Codec(e.to_string())
}

#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
pub trait Transport: AsyncTraitDeps {
    /// Carry one request to `serve`, and its answer back.
    async fn call(&self, req: Vec<u8>) -> Result<Vec<u8>, String>;
    /// A storage call failed, on either side. The engine must not be used again.
    fn failed(&self) {}
}

#[derive(Default, Serialize, Deserialize)]
struct WireChanges {
    private_identity: Option<PickledCrossSigningIdentity>,
    backup_version: Option<String>,
    backup_decryption_key: Option<BackupDecryptionKey>,
    dehydrated_device_pickle_key: Option<DehydratedDeviceKey>,
    sessions: Vec<PickledSession>,
    message_hashes: Vec<OlmMessageHash>,
    inbound_group_sessions: Vec<PickledInboundGroupSession>,
    outbound_group_sessions: Vec<PickledOutboundGroupSession>,
    key_requests: Vec<GossipRequest>,
    identities: [Vec<UserIdentityData>; 3],
    devices: [Vec<DeviceData>; 3],
    withheld: BTreeMap<OwnedRoomId, BTreeMap<String, RoomKeyWithheldEntry>>,
    room_settings: HashMap<OwnedRoomId, RoomSettings>,
    secrets: Vec<(SecretName, String)>,
    next_batch_token: Option<String>,
    bundles: Vec<StoredRoomKeyBundleData>,
    downloaded: HashSet<OwnedRoomId>,
    pending_bundles: HashMap<OwnedRoomId, Option<RoomPendingKeyBundleDetails>>,
}

#[derive(Serialize, Deserialize)]
enum Req {
    LoadAccount,
    LoadIdentity,
    SaveChanges(Box<WireChanges>),
    SaveAccount(PickledAccount),
    SaveInbound(Vec<PickledInboundGroupSession>, Option<String>),
    GetSessions(String),
    GetInbound(OwnedRoomId, String),
    GetWithheld(OwnedRoomId, String),
    GetWithheldByRoom(OwnedRoomId),
    AllInbound,
    InboundCounts(Option<String>),
    InboundByRoom(OwnedRoomId),
    InboundForDevice(Curve25519PublicKey, u8, Option<String>, usize),
    InboundForBackup(String, usize),
    MarkBackedUp(String, Vec<(OwnedRoomId, String)>),
    ResetBackup,
    LoadBackupKeys,
    LoadDehydratedKey,
    DeleteDehydratedKey,
    GetOutbound(OwnedRoomId),
    LoadTracked,
    SaveTracked(Vec<(OwnedUserId, bool)>),
    GetDevice(OwnedUserId, OwnedDeviceId),
    GetUserDevices(OwnedUserId),
    GetOwnDevice,
    GetIdentity(OwnedUserId),
    IsKnown(OlmMessageHash),
    GetSecretRequest(String),
    GetSecretRequestByInfo(SecretInfo),
    UnsentSecretRequests,
    DeleteSecretRequest(String),
    GetSecrets(SecretName),
    DeleteSecrets(SecretName),
    GetRoomSettings(OwnedRoomId),
    GetBundle(OwnedRoomId, OwnedUserId),
    PendingBundle(OwnedRoomId),
    AllPendingBundles,
    HasDownloadedAll(OwnedRoomId),
    GetCustom(String),
    SetCustom(String, Vec<u8>),
    RemoveCustom(String),
    TryLock(u32, String, String),
    NextBatch,
    DeleteNextBatch,
    Size,
}
fn sender_data_type(n: u8) -> std::result::Result<SenderDataType, String> {
    Ok(match n {
        1 => SenderDataType::UnknownDevice,
        2 => SenderDataType::DeviceInfo,
        3 => SenderDataType::VerificationViolation,
        4 => SenderDataType::SenderUnverified,
        5 => SenderDataType::SenderVerified,
        n => return Err(format!("no sender data type {n}")),
    })
}

async fn pickle_inbound(v: Vec<InboundGroupSession>) -> Vec<PickledInboundGroupSession> {
    let mut out = Vec::with_capacity(v.len());
    for s in &v {
        out.push(s.pickle().await);
    }
    out
}

fn unpickle_inbound(v: Vec<PickledInboundGroupSession>) -> Result<Vec<InboundGroupSession>> {
    v.into_iter()
        .map(|p| InboundGroupSession::from_pickle(p).map_err(codec))
        .collect()
}

// ---------------------------------------------------------------- page side

pub struct BridgeStore<T> {
    t: T,
    account: RwLock<Option<StaticAccountData>>,
    save: tokio::sync::Mutex<()>,
}
impl<T> fmt::Debug for BridgeStore<T> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BridgeStore")
    }
}
impl<T: Transport> BridgeStore<T> {
    pub fn new(t: T) -> Self {
        Self {
            t,
            account: RwLock::new(None),
            save: Default::default(),
        }
    }
    async fn ask<R: DeserializeOwned>(&self, r: Req) -> Result<R> {
        let ask = async {
            let mut req = BUILD.to_vec();
            req.extend(enc(&r)?);
            let reply = self.t.call(req).await.map_err(BridgeError::Transport)?;
            dec::<std::result::Result<R, String>>(&reply)?.map_err(BridgeError::Remote)
        };
        ask.await.map_err(|e| self.bad(e))
    }
    /// Every failure on this side passes here: the engine doesn't always pass
    /// one on, and syncing on past it can lose a key.
    fn bad(&self, e: BridgeError) -> BridgeError {
        self.t.failed();
        e
    }
    fn unpickle_inbound(
        &self,
        v: Vec<PickledInboundGroupSession>,
    ) -> Result<Vec<InboundGroupSession>> {
        unpickle_inbound(v).map_err(|e| self.bad(e))
    }
    /// What the SDK's own storage tests ask a store for.
    pub fn get_static_account(&self) -> Option<StaticAccountData> {
        self.account.read().unwrap().clone()
    }
    fn account_data(&self) -> Result<StaticAccountData> {
        self.account
            .read()
            .unwrap()
            .clone()
            .ok_or_else(|| self.bad(BridgeError::Store(CryptoStoreError::AccountUnset)))
    }
    /// The device keys sessions are unpickled with: as the IndexedDB store
    /// does, those of our own stored device.
    async fn device_keys(&self) -> Result<DeviceKeys> {
        Ok(self.get_own_device().await?.as_device_keys().clone())
    }
}

#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
impl<T: Transport> CryptoStore for BridgeStore<T> {
    type Error = BridgeError;

    async fn load_account(&self) -> Result<Option<Account>> {
        let Some(p) = self.ask::<Option<PickledAccount>>(Req::LoadAccount).await? else {
            return Ok(None);
        };
        let a = Account::from_pickle(p).map_err(|e| self.bad(codec(e)))?;
        *self.account.write().unwrap() = Some(a.static_data().clone());
        Ok(Some(a))
    }
    async fn load_identity(&self) -> Result<Option<PrivateCrossSigningIdentity>> {
        self.ask::<Option<PickledCrossSigningIdentity>>(Req::LoadIdentity)
            .await?
            .map(|p| PrivateCrossSigningIdentity::from_pickle(p).map_err(|e| self.bad(codec(e))))
            .transpose()
    }
    async fn save_changes(&self, c: Changes) -> Result<()> {
        // Pickling and sending stay in order, as in the IndexedDB store.
        let _guard = self.save.lock().await;
        let mut w = WireChanges {
            private_identity: match &c.private_identity {
                Some(i) => Some(i.pickle().await),
                None => None,
            },
            backup_version: c.backup_version,
            backup_decryption_key: c.backup_decryption_key,
            dehydrated_device_pickle_key: c.dehydrated_device_pickle_key,
            message_hashes: c.message_hashes,
            inbound_group_sessions: pickle_inbound(c.inbound_group_sessions).await,
            key_requests: c.key_requests,
            identities: [
                c.identities.new,
                c.identities.changed,
                c.identities.unchanged,
            ],
            devices: [c.devices.new, c.devices.changed, c.devices.deleted],
            withheld: c.withheld_session_info,
            room_settings: c.room_settings,
            secrets: c
                .secrets
                .iter()
                .map(|s| (s.secret_name.clone(), s.secret.to_string()))
                .collect(),
            next_batch_token: c.next_batch_token,
            bundles: c.received_room_key_bundles,
            downloaded: c.room_key_backups_fully_downloaded,
            pending_bundles: c.rooms_pending_key_bundle,
            ..Default::default()
        };
        for s in &c.sessions {
            w.sessions.push(s.pickle().await);
        }
        for s in &c.outbound_group_sessions {
            w.outbound_group_sessions.push(s.pickle().await);
        }
        self.ask(Req::SaveChanges(Box::new(w))).await
    }
    async fn save_pending_changes(&self, c: PendingChanges) -> Result<()> {
        let _guard = self.save.lock().await;
        let Some(a) = c.account else { return Ok(()) };
        *self.account.write().unwrap() = Some(a.static_data().clone());
        self.ask(Req::SaveAccount(a.pickle())).await
    }
    async fn save_inbound_group_sessions(
        &self,
        s: Vec<InboundGroupSession>,
        v: Option<&str>,
    ) -> Result<()> {
        let _guard = self.save.lock().await;
        self.ask(Req::SaveInbound(pickle_inbound(s).await, v.map(Into::into)))
            .await
    }
    async fn get_sessions(&self, k: &str) -> Result<Option<Vec<Session>>> {
        let Some(v) = self
            .ask::<Option<Vec<PickledSession>>>(Req::GetSessions(k.into()))
            .await?
        else {
            return Ok(None);
        };
        let keys = self.device_keys().await?;
        v.into_iter()
            .map(|p| Session::from_pickle(keys.clone(), p).map_err(|e| self.bad(codec(e))))
            .collect::<Result<Vec<_>>>()
            .map(Some)
    }
    async fn get_inbound_group_session(
        &self,
        r: &RoomId,
        s: &str,
    ) -> Result<Option<InboundGroupSession>> {
        self.ask::<Option<PickledInboundGroupSession>>(Req::GetInbound(r.into(), s.into()))
            .await?
            .map(|p| InboundGroupSession::from_pickle(p).map_err(|e| self.bad(codec(e))))
            .transpose()
    }
    async fn get_withheld_info(&self, r: &RoomId, s: &str) -> Result<Option<RoomKeyWithheldEntry>> {
        self.ask(Req::GetWithheld(r.into(), s.into())).await
    }
    async fn get_withheld_sessions_by_room_id(
        &self,
        r: &RoomId,
    ) -> Result<Vec<RoomKeyWithheldEntry>> {
        self.ask(Req::GetWithheldByRoom(r.into())).await
    }
    async fn get_inbound_group_sessions(&self) -> Result<Vec<InboundGroupSession>> {
        self.unpickle_inbound(self.ask(Req::AllInbound).await?)
    }
    async fn inbound_group_session_counts(&self, v: Option<&str>) -> Result<RoomKeyCounts> {
        let (total, backed_up) = self.ask(Req::InboundCounts(v.map(Into::into))).await?;
        Ok(RoomKeyCounts { total, backed_up })
    }
    async fn get_inbound_group_sessions_by_room_id(
        &self,
        r: &RoomId,
    ) -> Result<Vec<InboundGroupSession>> {
        self.unpickle_inbound(self.ask(Req::InboundByRoom(r.into())).await?)
    }
    async fn get_inbound_group_sessions_for_device_batch(
        &self,
        k: Curve25519PublicKey,
        t: SenderDataType,
        after: Option<String>,
        limit: usize,
    ) -> Result<Vec<InboundGroupSession>> {
        self.unpickle_inbound(
            self.ask(Req::InboundForDevice(k, t as u8, after, limit))
                .await?,
        )
    }
    async fn inbound_group_sessions_for_backup(
        &self,
        v: &str,
        n: usize,
    ) -> Result<Vec<InboundGroupSession>> {
        self.unpickle_inbound(self.ask(Req::InboundForBackup(v.into(), n)).await?)
    }
    async fn mark_inbound_group_sessions_as_backed_up(
        &self,
        v: &str,
        ids: &[(&RoomId, &str)],
    ) -> Result<()> {
        let ids = ids
            .iter()
            .map(|(r, s)| ((*r).to_owned(), (*s).to_owned()))
            .collect();
        self.ask(Req::MarkBackedUp(v.into(), ids)).await
    }
    async fn reset_backup_state(&self) -> Result<()> {
        self.ask(Req::ResetBackup).await
    }
    async fn load_backup_keys(&self) -> Result<BackupKeys> {
        let (decryption_key, backup_version) = self.ask(Req::LoadBackupKeys).await?;
        Ok(BackupKeys {
            decryption_key,
            backup_version,
        })
    }
    async fn load_dehydrated_device_pickle_key(&self) -> Result<Option<DehydratedDeviceKey>> {
        self.ask(Req::LoadDehydratedKey).await
    }
    async fn delete_dehydrated_device_pickle_key(&self) -> Result<()> {
        self.ask(Req::DeleteDehydratedKey).await
    }
    async fn get_outbound_group_session(&self, r: &RoomId) -> Result<Option<OutboundGroupSession>> {
        let a = self.account_data()?;
        self.ask::<Option<PickledOutboundGroupSession>>(Req::GetOutbound(r.into()))
            .await?
            .map(|p| {
                OutboundGroupSession::from_pickle(a.device_id, a.identity_keys, p)
                    .map_err(|e| self.bad(codec(e)))
            })
            .transpose()
    }
    async fn load_tracked_users(&self) -> Result<Vec<TrackedUser>> {
        self.ask(Req::LoadTracked).await
    }
    async fn save_tracked_users(&self, u: &[(&UserId, bool)]) -> Result<()> {
        self.ask(Req::SaveTracked(
            u.iter().map(|(u, d)| ((*u).to_owned(), *d)).collect(),
        ))
        .await
    }
    async fn get_device(&self, u: &UserId, d: &DeviceId) -> Result<Option<DeviceData>> {
        self.ask(Req::GetDevice(u.into(), d.into())).await
    }
    async fn get_user_devices(&self, u: &UserId) -> Result<HashMap<OwnedDeviceId, DeviceData>> {
        self.ask(Req::GetUserDevices(u.into())).await
    }
    async fn get_own_device(&self) -> Result<DeviceData> {
        self.ask(Req::GetOwnDevice).await
    }
    async fn get_user_identity(&self, u: &UserId) -> Result<Option<UserIdentityData>> {
        self.ask(Req::GetIdentity(u.into())).await
    }
    async fn is_message_known(&self, h: &OlmMessageHash) -> Result<bool> {
        self.ask(Req::IsKnown(OlmMessageHash {
            sender_key: h.sender_key.clone(),
            hash: h.hash.clone(),
        }))
        .await
    }
    async fn get_outgoing_secret_requests(
        &self,
        id: &TransactionId,
    ) -> Result<Option<GossipRequest>> {
        self.ask(Req::GetSecretRequest(id.to_string())).await
    }
    async fn get_secret_request_by_info(&self, i: &SecretInfo) -> Result<Option<GossipRequest>> {
        self.ask(Req::GetSecretRequestByInfo(i.clone())).await
    }
    async fn get_unsent_secret_requests(&self) -> Result<Vec<GossipRequest>> {
        self.ask(Req::UnsentSecretRequests).await
    }
    async fn delete_outgoing_secret_requests(&self, id: &TransactionId) -> Result<()> {
        self.ask(Req::DeleteSecretRequest(id.to_string())).await
    }
    async fn get_secrets_from_inbox(&self, n: &SecretName) -> Result<Vec<Zeroizing<String>>> {
        Ok(self
            .ask::<Vec<String>>(Req::GetSecrets(n.clone()))
            .await?
            .into_iter()
            .map(Zeroizing::new)
            .collect())
    }
    async fn delete_secrets_from_inbox(&self, n: &SecretName) -> Result<()> {
        self.ask(Req::DeleteSecrets(n.clone())).await
    }
    async fn get_room_settings(&self, r: &RoomId) -> Result<Option<RoomSettings>> {
        self.ask(Req::GetRoomSettings(r.into())).await
    }
    async fn get_received_room_key_bundle_data(
        &self,
        r: &RoomId,
        u: &UserId,
    ) -> Result<Option<StoredRoomKeyBundleData>> {
        self.ask(Req::GetBundle(r.into(), u.into())).await
    }
    async fn get_pending_key_bundle_details_for_room(
        &self,
        r: &RoomId,
    ) -> Result<Option<RoomPendingKeyBundleDetails>> {
        self.ask(Req::PendingBundle(r.into())).await
    }
    async fn get_all_rooms_pending_key_bundles(&self) -> Result<Vec<RoomPendingKeyBundleDetails>> {
        self.ask(Req::AllPendingBundles).await
    }
    async fn has_downloaded_all_room_keys(&self, r: &RoomId) -> Result<bool> {
        self.ask(Req::HasDownloadedAll(r.into())).await
    }
    async fn get_custom_value(&self, k: &str) -> Result<Option<Vec<u8>>> {
        self.ask(Req::GetCustom(k.into())).await
    }
    async fn set_custom_value(&self, k: &str, v: Vec<u8>) -> Result<()> {
        self.ask(Req::SetCustom(k.into(), v)).await
    }
    async fn remove_custom_value(&self, k: &str) -> Result<()> {
        self.ask(Req::RemoveCustom(k.into())).await
    }
    async fn try_take_leased_lock(
        &self,
        ms: u32,
        k: &str,
        h: &str,
    ) -> Result<Option<CrossProcessLockGeneration>> {
        self.ask(Req::TryLock(ms, k.into(), h.into())).await
    }
    async fn next_batch_token(&self) -> Result<Option<String>> {
        self.ask(Req::NextBatch).await
    }
    async fn delete_next_batch_token(&self) -> Result<()> {
        self.ask(Req::DeleteNextBatch).await
    }
    // The native side owns the file, and opens and closes it itself.
    async fn close(&self) -> Result<()> {
        Ok(())
    }
    async fn reopen(&self) -> Result<()> {
        Ok(())
    }
    async fn get_size(&self) -> Result<Option<usize>> {
        self.ask(Req::Size).await
    }
}

// -------------------------------------------------------------- native side

/// Answer one request from `s`. Always an answer: a failure is one too.
pub async fn serve<S: CryptoStore>(s: &S, req: &[u8]) -> Vec<u8> {
    let r = match req.strip_prefix(&BUILD).map(dec::<Req>) {
        Some(Ok(r)) => answer(s, r).await,
        Some(Err(e)) => Err(e.to_string()),
        None => {
            Err("the page's crypto package and the app were built from different sources".into())
        }
    };
    r.unwrap_or_else(|e| refuse(&e))
}

/// The answer to a request that isn't to be carried out.
pub fn refuse(why: &str) -> Vec<u8> {
    enc(&std::result::Result::<(), String>::Err(why.into())).expect("a string encodes")
}

async fn answer<S: CryptoStore>(s: &S, r: Req) -> std::result::Result<Vec<u8>, String> {
    fn ok<T: Serialize>(v: T) -> std::result::Result<Vec<u8>, String> {
        enc(&std::result::Result::<T, String>::Ok(v)).map_err(|e| e.to_string())
    }
    macro_rules! get {
        ($e:expr) => {
            $e.await.map_err(|e| format!("{e:?}"))?
        };
    }
    let text = |e: BridgeError| e.to_string();
    match r {
        Req::LoadAccount => ok(get!(s.load_account()).map(|a| a.pickle())),
        Req::LoadIdentity => match get!(s.load_identity()) {
            Some(i) => ok(Some(i.pickle().await)),
            None => ok(None::<PickledCrossSigningIdentity>),
        },
        Req::SaveAccount(p) => {
            let account = Some(Account::from_pickle(p).map_err(|e| e.to_string())?);
            ok(get!(s.save_pending_changes(PendingChanges { account })))
        }
        Req::SaveChanges(w) => {
            let w = *w;
            let mut c = Changes {
                private_identity: w
                    .private_identity
                    .map(PrivateCrossSigningIdentity::from_pickle)
                    .transpose()
                    .map_err(|e| e.to_string())?,
                backup_version: w.backup_version,
                backup_decryption_key: w.backup_decryption_key,
                dehydrated_device_pickle_key: w.dehydrated_device_pickle_key,
                message_hashes: w.message_hashes,
                inbound_group_sessions: unpickle_inbound(w.inbound_group_sessions).map_err(text)?,
                key_requests: w.key_requests,
                withheld_session_info: w.withheld,
                room_settings: w.room_settings,
                secrets: w
                    .secrets
                    .into_iter()
                    .map(|(secret_name, v)| SecretsInboxItem {
                        secret_name,
                        secret: Zeroizing::new(v),
                    })
                    .collect(),
                next_batch_token: w.next_batch_token,
                received_room_key_bundles: w.bundles,
                room_key_backups_fully_downloaded: w.downloaded,
                rooms_pending_key_bundle: w.pending_bundles,
                ..Default::default()
            };
            let [new, changed, unchanged] = w.identities;
            c.identities = IdentityChanges {
                new,
                changed,
                unchanged,
            };
            let [new, changed, deleted] = w.devices;
            c.devices = DeviceChanges {
                new,
                changed,
                deleted,
            };
            if !w.sessions.is_empty() || !w.outbound_group_sessions.is_empty() {
                let a = get!(s.load_account()).ok_or("no account")?;
                let keys = a.device_keys();
                for p in w.sessions {
                    c.sessions
                        .push(Session::from_pickle(keys.clone(), p).map_err(|e| e.to_string())?);
                }
                if !w.outbound_group_sessions.is_empty() {
                    let d = a.static_data();
                    for p in w.outbound_group_sessions {
                        c.outbound_group_sessions.push(
                            OutboundGroupSession::from_pickle(
                                d.device_id.clone(),
                                d.identity_keys.clone(),
                                p,
                            )
                            .map_err(|e| e.to_string())?,
                        );
                    }
                }
            }
            ok(get!(s.save_changes(c)))
        }
        Req::SaveInbound(v, b) => ok(get!(
            s.save_inbound_group_sessions(unpickle_inbound(v).map_err(text)?, b.as_deref())
        )),
        Req::GetSessions(k) => match get!(s.get_sessions(&k)) {
            Some(v) => {
                let mut out = Vec::new();
                for x in &v {
                    out.push(x.pickle().await);
                }
                ok(Some(out))
            }
            None => ok(None::<Vec<PickledSession>>),
        },
        Req::GetInbound(r, id) => match get!(s.get_inbound_group_session(&r, &id)) {
            Some(x) => ok(Some(x.pickle().await)),
            None => ok(None::<PickledInboundGroupSession>),
        },
        Req::GetWithheld(r, id) => ok(get!(s.get_withheld_info(&r, &id))),
        Req::GetWithheldByRoom(r) => ok(get!(s.get_withheld_sessions_by_room_id(&r))),
        Req::AllInbound => ok(pickle_inbound(get!(s.get_inbound_group_sessions())).await),
        Req::InboundCounts(v) => {
            let c = get!(s.inbound_group_session_counts(v.as_deref()));
            ok((c.total, c.backed_up))
        }
        Req::InboundByRoom(r) => {
            ok(pickle_inbound(get!(s.get_inbound_group_sessions_by_room_id(&r))).await)
        }
        Req::InboundForDevice(k, t, a, n) => ok(pickle_inbound(get!(
            s.get_inbound_group_sessions_for_device_batch(k, sender_data_type(t)?, a, n)
        ))
        .await),
        Req::InboundForBackup(v, n) => {
            ok(pickle_inbound(get!(s.inbound_group_sessions_for_backup(&v, n))).await)
        }
        Req::MarkBackedUp(v, ids) => {
            let ids: Vec<(&RoomId, &str)> = ids.iter().map(|(r, s)| (&**r, s.as_str())).collect();
            ok(get!(s.mark_inbound_group_sessions_as_backed_up(&v, &ids)))
        }
        Req::ResetBackup => ok(get!(s.reset_backup_state())),
        Req::LoadBackupKeys => {
            let k = get!(s.load_backup_keys());
            ok((k.decryption_key, k.backup_version))
        }
        Req::LoadDehydratedKey => ok(get!(s.load_dehydrated_device_pickle_key())),
        Req::DeleteDehydratedKey => ok(get!(s.delete_dehydrated_device_pickle_key())),
        Req::GetOutbound(r) => match get!(s.get_outbound_group_session(&r)) {
            Some(x) => ok(Some(x.pickle().await)),
            None => ok(None::<PickledOutboundGroupSession>),
        },
        Req::LoadTracked => ok(get!(s.load_tracked_users())),
        Req::SaveTracked(u) => {
            let u: Vec<(&UserId, bool)> = u.iter().map(|(u, d)| (&**u, *d)).collect();
            ok(get!(s.save_tracked_users(&u)))
        }
        Req::GetDevice(u, d) => ok(get!(s.get_device(&u, &d))),
        Req::GetUserDevices(u) => ok(get!(s.get_user_devices(&u))),
        Req::GetOwnDevice => ok(get!(s.get_own_device())),
        Req::GetIdentity(u) => ok(get!(s.get_user_identity(&u))),
        Req::IsKnown(h) => ok(get!(s.is_message_known(&h))),
        Req::GetSecretRequest(id) => ok(get!(
            s.get_outgoing_secret_requests(<&TransactionId>::from(id.as_str()))
        )),
        Req::GetSecretRequestByInfo(i) => ok(get!(s.get_secret_request_by_info(&i))),
        Req::UnsentSecretRequests => ok(get!(s.get_unsent_secret_requests())),
        Req::DeleteSecretRequest(id) => ok(get!(
            s.delete_outgoing_secret_requests(<&TransactionId>::from(id.as_str()))
        )),
        Req::GetSecrets(n) => ok(get!(s.get_secrets_from_inbox(&n))
            .iter()
            .map(|z| z.to_string())
            .collect::<Vec<_>>()),
        Req::DeleteSecrets(n) => ok(get!(s.delete_secrets_from_inbox(&n))),
        Req::GetRoomSettings(r) => ok(get!(s.get_room_settings(&r))),
        Req::GetBundle(r, u) => ok(get!(s.get_received_room_key_bundle_data(&r, &u))),
        Req::PendingBundle(r) => ok(get!(s.get_pending_key_bundle_details_for_room(&r))),
        Req::AllPendingBundles => ok(get!(s.get_all_rooms_pending_key_bundles())),
        Req::HasDownloadedAll(r) => ok(get!(s.has_downloaded_all_room_keys(&r))),
        Req::GetCustom(k) => ok(get!(s.get_custom_value(&k))),
        Req::SetCustom(k, v) => ok(get!(s.set_custom_value(&k, v))),
        Req::RemoveCustom(k) => ok(get!(s.remove_custom_value(&k))),
        Req::TryLock(ms, k, h) => ok(get!(s.try_take_leased_lock(ms, &k, &h))),
        Req::NextBatch => ok(get!(s.next_batch_token())),
        Req::DeleteNextBatch => ok(get!(s.delete_next_batch_token())),
        Req::Size => ok(get!(s.get_size())),
    }
}
