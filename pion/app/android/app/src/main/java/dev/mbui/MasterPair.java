package dev.mbui;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.RSAPrivateCrtKey;
import java.security.interfaces.RSAPrivateKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.MGF1ParameterSpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.security.spec.RSAPublicKeySpec;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.OAEPParameterSpec;
import javax.crypto.spec.PSource;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pure-JVM codec, selection/recovery policy, and atomic persistence helper for Android's single-file
 * {@code secure-user/master.pair} (shared by {@link CoreHost} and plain-JVM unit test {@code MasterPairTest}).
 *
 * <p>Binary format: {@code [VERSION_PAIR, FORMAT]} + 32-byte {@code personPubSha256} + big-endian
 * {@code uint16 pubLen} + X.509 SPKI {@code pubBytes} + {@code privBlob}, where {@code privBlob} is
 * {@code [VERSION_LEGACY_PRIV, FORMAT_LEGACY_PRIV]} + big-endian {@code uint16 wrappedLen} + RSA-OAEP-wrapped
 * AES-256 key + 12-byte GCM IV + AES-GCM ciphertext of PKCS#8 private key.
 * The GCM AAD binds {@code "stillfail-master/2\0" || SHA-256(pubBytes) || personPubSha256} so tampering with
 * {@code pubBytes} or substituting a different {@code PERSON} Keystore key fails closed.
 */
final class MasterPair {
    static final byte VERSION_LEGACY_PRIV = 1;
    static final byte FORMAT_LEGACY_PRIV = 1;
    static final byte VERSION_PAIR = 3;
    static final byte FORMAT = 2;
    static final int PERSON_HASH_LEN = 32;
    static final int IV_LEN = 12;
    static final byte[] MASTER_AAD_V1 = "stillfail-master/1".getBytes(StandardCharsets.UTF_8);
    private static final byte[] MASTER_AAD_V2_PREFIX = "stillfail-master/2\u0000".getBytes(StandardCharsets.UTF_8);
    static final OAEPParameterSpec OAEP = new OAEPParameterSpec(
            "SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT);

    private MasterPair() {}

    @FunctionalInterface
    interface ThrowingRunnable {
        void run() throws Exception;
    }

    enum PairFailure {
        PARSE_ERROR,
        PERSON_KEY_MISSING,
        PERSON_HASH_MISMATCH,
        GCM_AUTH_FAILED,
        MODULUS_MISMATCH,
        TRANSIENT_OR_KEYSTORE,
    }

    static boolean isPermanentPairFailure(PairFailure kind) {
        return kind == PairFailure.PARSE_ERROR
                || kind == PairFailure.PERSON_KEY_MISSING
                || kind == PairFailure.PERSON_HASH_MISMATCH
                || kind == PairFailure.GCM_AUTH_FAILED
                || kind == PairFailure.MODULUS_MISMATCH;
    }

    static final class PermanentInvalidationException extends Exception {
        final PairFailure kind;

        PermanentInvalidationException(PairFailure kind, String message) {
            super(message);
            this.kind = kind;
        }
    }

    static final class PersonKeyResult {
        final PublicKey publicKey;
        final boolean regenerated;

        PersonKeyResult(PublicKey publicKey, boolean regenerated) {
            this.publicKey = publicKey;
            this.regenerated = regenerated;
        }
    }

    interface PairKeystore {
        /**
         * Read-only lookup of the existing {@code PERSON} certificate public key (driven by {@code getKey} first).
         * Throws {@link PermanentInvalidationException}({@link PairFailure#PERSON_KEY_MISSING}) only when
         * {@code getKey(PERSON, null)} returns {@code null}. Transient/query/metadata errors propagate untouched.
         */
        PublicKey readPersonCertPublicKey() throws Exception;

        default byte[] readPersonCertHash() throws Exception {
            return sha256(readPersonCertPublicKey().getEncoded());
        }

        /** Unwraps the AES-256 key sealed under {@code PERSON}. Transient errors must propagate untouched. */
        byte[] unwrapAesKey(byte[] wrapped) throws Exception;
    }

    interface WriteKeystore {
        /**
         * Checks {@code getKey(PERSON, null)} under {@code PERSON_KEY_LOCK}, invoking {@code clearMaster} before
         * recreating {@code PERSON} only when missing ({@code null}) or permanently invalidated, and returning both
         * the active {@code PERSON} public key and whether it had to be regenerated.
         */
        PersonKeyResult ensurePersonKey(ThrowingRunnable clearMaster) throws Exception;

        default KeyPair generateMasterKeyPair() throws Exception {
            KeyPairGenerator gen = KeyPairGenerator.getInstance("RSA");
            gen.initialize(2048);
            return gen.generateKeyPair();
        }
    }

    static final class ParsedPair {
        final byte[] personPubSha256;
        final byte[] pubBytes;
        final byte[] privBlob;

        ParsedPair(byte[] personPubSha256, byte[] pubBytes, byte[] privBlob) {
            this.personPubSha256 = personPubSha256;
            this.pubBytes = pubBytes;
            this.privBlob = privBlob;
        }
    }

    static final class PrivParts {
        final byte[] wrapped;
        final byte[] iv;
        final byte[] ciphertext;

        PrivParts(byte[] wrapped, byte[] iv, byte[] ciphertext) {
            this.wrapped = wrapped;
            this.iv = iv;
            this.ciphertext = ciphertext;
        }
    }

    static byte[] sha256(byte[] data) throws Exception {
        return MessageDigest.getInstance("SHA-256").digest(data);
    }

    static byte[] aadV2(byte[] pubBytes, byte[] personPubSha256) throws Exception {
        if (personPubSha256 == null || personPubSha256.length != PERSON_HASH_LEN) {
            throw new IllegalArgumentException("person key hash must be 32 bytes");
        }
        byte[] pubDigest = sha256(pubBytes);
        byte[] out = new byte[MASTER_AAD_V2_PREFIX.length + pubDigest.length + personPubSha256.length];
        System.arraycopy(MASTER_AAD_V2_PREFIX, 0, out, 0, MASTER_AAD_V2_PREFIX.length);
        System.arraycopy(pubDigest, 0, out, MASTER_AAD_V2_PREFIX.length, pubDigest.length);
        System.arraycopy(personPubSha256, 0, out, MASTER_AAD_V2_PREFIX.length + pubDigest.length, personPubSha256.length);
        return out;
    }

    static byte[] encodePrivBlob(byte[] wrapped, byte[] iv, byte[] ciphertext) {
        if (wrapped.length == 0 || wrapped.length > 0xffff) {
            throw new IllegalArgumentException("master private wrapped key length out of range");
        }
        if (iv.length != IV_LEN) {
            throw new IllegalArgumentException("master private IV must be 12 bytes");
        }
        if (ciphertext.length == 0) {
            throw new IllegalArgumentException("master private ciphertext is empty");
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(4 + wrapped.length + iv.length + ciphertext.length);
        out.write(VERSION_LEGACY_PRIV);
        out.write(FORMAT_LEGACY_PRIV);
        out.write((wrapped.length >>> 8) & 0xff);
        out.write(wrapped.length & 0xff);
        out.write(wrapped, 0, wrapped.length);
        out.write(iv, 0, iv.length);
        out.write(ciphertext, 0, ciphertext.length);
        return out.toByteArray();
    }

    static PrivParts parsePrivBlob(byte[] blob) {
        if (blob == null || blob.length <= 4 + IV_LEN || blob[0] != VERSION_LEGACY_PRIV || blob[1] != FORMAT_LEGACY_PRIV) {
            throw new IllegalArgumentException("master private blob: not a sealed value");
        }
        ByteBuffer rest = ByteBuffer.wrap(blob, 2, blob.length - 2);
        int wrappedLen = rest.getShort() & 0xffff;
        if (wrappedLen == 0 || rest.remaining() <= wrappedLen + IV_LEN) {
            throw new IllegalArgumentException("master private blob: truncated");
        }
        byte[] wrapped = new byte[wrappedLen];
        rest.get(wrapped);
        byte[] iv = new byte[IV_LEN];
        rest.get(iv);
        byte[] ciphertext = new byte[rest.remaining()];
        rest.get(ciphertext);
        return new PrivParts(wrapped, iv, ciphertext);
    }

    static byte[] encodePair(byte[] personPubSha256, byte[] pubBytes, byte[] privBlob) {
        if (personPubSha256 == null || personPubSha256.length != PERSON_HASH_LEN) {
            throw new IllegalArgumentException("master.pair person key hash must be 32 bytes");
        }
        if (pubBytes == null || pubBytes.length == 0 || pubBytes.length > 0xffff) {
            throw new IllegalArgumentException("master.pair public key length out of range");
        }
        if (privBlob == null || privBlob.length <= 4 + IV_LEN) {
            throw new IllegalArgumentException("master.pair private blob is invalid");
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream(4 + PERSON_HASH_LEN + pubBytes.length + privBlob.length);
        out.write(VERSION_PAIR);
        out.write(FORMAT);
        out.write(personPubSha256, 0, PERSON_HASH_LEN);
        out.write((pubBytes.length >>> 8) & 0xff);
        out.write(pubBytes.length & 0xff);
        out.write(pubBytes, 0, pubBytes.length);
        out.write(privBlob, 0, privBlob.length);
        return out.toByteArray();
    }

    static ParsedPair parsePair(byte[] bundle) {
        if (bundle == null || bundle.length <= 4 + PERSON_HASH_LEN || bundle[0] != VERSION_PAIR || bundle[1] != FORMAT) {
            throw new IllegalArgumentException("master.pair: not a pair bundle");
        }
        ByteBuffer rest = ByteBuffer.wrap(bundle, 2, bundle.length - 2);
        byte[] personHash = new byte[PERSON_HASH_LEN];
        rest.get(personHash);
        int pubLen = rest.getShort() & 0xffff;
        if (pubLen == 0 || rest.remaining() <= pubLen + 4 + IV_LEN) {
            throw new IllegalArgumentException("master.pair: truncated");
        }
        byte[] pubBytes = new byte[pubLen];
        rest.get(pubBytes);
        byte[] privBlob = new byte[rest.remaining()];
        rest.get(privBlob);
        if (privBlob[0] != VERSION_LEGACY_PRIV || privBlob[1] != FORMAT_LEGACY_PRIV) {
            throw new IllegalArgumentException("master.pair: invalid private blob header");
        }
        return new ParsedPair(personHash, pubBytes, privBlob);
    }

    static byte[] encryptPrivate(byte[] pkcs8, byte[] aesKey, byte[] iv, byte[] aad) throws Exception {
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, iv));
        c.updateAAD(aad);
        return c.doFinal(pkcs8);
    }

    static PublicKey decodePublic(byte[] pubBytes) throws GeneralSecurityException {
        return KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(pubBytes));
    }

    static PrivateKey decryptPrivate(PrivParts parts, byte[] aesKey, byte[] aad) throws Exception {
        byte[] pkcs8 = null;
        try {
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(aesKey, "AES"), new GCMParameterSpec(128, parts.iv));
            c.updateAAD(aad);
            pkcs8 = c.doFinal(parts.ciphertext);
            return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(pkcs8));
        } finally {
            if (aesKey != null) Arrays.fill(aesKey, (byte) 0);
            if (pkcs8 != null) Arrays.fill(pkcs8, (byte) 0);
        }
    }

    static boolean modulusMatches(PublicKey pub, PrivateKey priv) {
        if (!(pub instanceof RSAPublicKey rsaPub) || !(priv instanceof RSAPrivateKey rsaPriv)) {
            return false;
        }
        return rsaPriv.getModulus().equals(rsaPub.getModulus());
    }

    /** Deletes any existing master files; throws {@link IOException} if any deletion fails so callers abort before rotating {@code PERSON}. */
    static void clearMasterFiles(File pairFile, File pubFile, File privFile) throws IOException {
        File dir = null;
        for (File f : new File[] {pairFile, pubFile, privFile}) {
            if (f != null && f.exists()) {
                if (dir == null) dir = f.getParentFile();
                if (!f.delete()) {
                    throw new IOException("failed to delete stale master file: " + f.getName());
                }
            }
        }
        if (dir != null) {
            try (FileChannel ch = FileChannel.open(dir.toPath(), StandardOpenOption.READ)) {
                ch.force(true);
            } catch (IOException ignored) {
                // Best-effort parent directory fsync after successful deletions.
            }
        }
    }

    private static void bestEffortDelete(File file) {
        try {
            if (file != null && file.exists()) file.delete();
        } catch (Throwable ignored) {}
    }

    /** Returns true if {@code dir} contains any sealed file (anything other than {@code master.*} or {@code *.tmp}), failing closed on unreadable directories. */
    static boolean hasSealedFiles(File dir) {
        if (dir == null || !dir.isDirectory()) {
            return false;
        }
        File[] kids = dir.listFiles();
        if (kids == null) {
            return true;
        }
        for (File f : kids) {
            if (!f.isFile()) continue;
            String name = f.getName();
            if (name.startsWith("master.") || name.endsWith(".tmp")) continue;
            return true;
        }
        return false;
    }

    /**
     * Returns legacy {@code master.pub} if valid; if missing/corrupt, throws when sealed ciphertext files already
     * exist in the directory (protecting readable {@code master.priv}) and returns {@code null} otherwise.
     */
    static PublicKey ensureLegacyPublic(File pubFile, File privFile) throws IOException {
        if (pubFile.exists()) {
            try {
                return decodePublic(Files.readAllBytes(pubFile.toPath()));
            } catch (GeneralSecurityException e) {
                // Fall through to sealed-file check.
            }
        }
        if (hasSealedFiles(privFile.getParentFile())) {
            throw new IllegalStateException("legacy master.pub missing while master.priv exists");
        }
        return null;
    }

    /** Seals {@code pair} under {@code personPub}, commits {@code master.pair} atomically, then best-effort cleans legacy files. */
    static void sealAndCommitPair(File pairFile, File pubFile, File privFile, PublicKey personPub, KeyPair pair) throws Exception {
        byte[] personEncoded = personPub.getEncoded();
        byte[] personHash = sha256(personEncoded);
        byte[] pubBytes = pair.getPublic().getEncoded();
        byte[] privBytes = pair.getPrivate().getEncoded();
        byte[] fresh = new byte[32];
        try {
            new SecureRandom().nextBytes(fresh);
            PublicKey half = KeyFactory.getInstance("RSA").generatePublic(new X509EncodedKeySpec(personEncoded));
            Cipher wrap = Cipher.getInstance("RSA/ECB/OAEPPadding");
            wrap.init(Cipher.ENCRYPT_MODE, half, OAEP);
            byte[] wrapped = wrap.doFinal(fresh);
            byte[] iv = new byte[IV_LEN];
            new SecureRandom().nextBytes(iv);
            byte[] ct = encryptPrivate(privBytes, fresh, iv, aadV2(pubBytes, personHash));
            byte[] privBlob = encodePrivBlob(wrapped, iv, ct);
            byte[] bundle = encodePair(personHash, pubBytes, privBlob);
            keepAtomic(pairFile, bundle);
        } finally {
            Arrays.fill(fresh, (byte) 0);
            Arrays.fill(privBytes, (byte) 0);
        }
        // Best-effort cleanup of legacy dual files after committing master.pair (never roll back master.pair).
        bestEffortDelete(pubFile);
        bestEffortDelete(privFile);
    }

    /** Production write-side selection entry: single {@code PERSON} check, preferring {@code master.pair} over legacy files. */
    static PublicKey ensureMaster(File pairFile, File pubFile, File privFile, WriteKeystore writeKs) throws Exception {
        PersonKeyResult pk = writeKs.ensurePersonKey(() -> clearMasterFiles(pairFile, pubFile, privFile));
        PublicKey personPub = pk.publicKey;
        byte[] personHash = sha256(personPub.getEncoded());
        if (!pk.regenerated) {
            if (pairFile.exists()) {
                try {
                    ParsedPair parsed = parsePair(Files.readAllBytes(pairFile.toPath()));
                    if (Arrays.equals(parsed.personPubSha256, personHash)) {
                        return decodePublic(parsed.pubBytes);
                    }
                } catch (IllegalArgumentException | GeneralSecurityException ignored) {
                    // Corrupt or mismatched master.pair: fall through to regenerate and atomically overwrite.
                }
            } else if (privFile.exists()) {
                PublicKey legacyPub = ensureLegacyPublic(pubFile, privFile);
                if (legacyPub != null) {
                    return legacyPub;
                }
            }
        }
        KeyPair pair = writeKs.generateMasterKeyPair();
        sealAndCommitPair(pairFile, pubFile, privFile, personPub, pair);
        return pair.getPublic();
    }

    /** Production read-side selection entry: prefers {@code master.pair} whenever present, else opens legacy files. */
    static PrivateKey openMaster(File pairFile, File pubFile, File privFile, PairKeystore ks) throws Exception {
        if (pairFile.exists()) {
            return openPair(pairFile, ks);
        }
        return openLegacy(pairFile, pubFile, privFile, ks);
    }

    /**
     * Opens {@code master.pair}. Only structural parse error, {@code PERSON} certificate hash mismatch,
     * {@link AEADBadTagException}, or modulus mismatch delete {@code pairFile} and throw
     * {@link PermanentInvalidationException}. Missing {@code PERSON} key throws {@link PairFailure#PERSON_KEY_MISSING}
     * without deleting files yet; all transient Keystore/unwrap/IO errors propagate untouched.
     */
    static PrivateKey openPair(File pairFile, PairKeystore ks) throws Exception {
        byte[] raw = Files.readAllBytes(pairFile.toPath());
        final ParsedPair parsed;
        final PrivParts parts;
        final PublicKey pub;
        try {
            parsed = parsePair(raw);
            parts = parsePrivBlob(parsed.privBlob);
            pub = decodePublic(parsed.pubBytes);
        } catch (IllegalArgumentException | GeneralSecurityException e) {
            bestEffortDelete(pairFile);
            throw new PermanentInvalidationException(PairFailure.PARSE_ERROR, "master.pair corrupted");
        }
        byte[] personHash = ks.readPersonCertHash();
        if (!Arrays.equals(parsed.personPubSha256, personHash)) {
            bestEffortDelete(pairFile);
            throw new PermanentInvalidationException(PairFailure.PERSON_HASH_MISMATCH, "master.pair person key changed");
        }
        byte[] opened = ks.unwrapAesKey(parts.wrapped);
        final PrivateKey priv;
        try {
            priv = decryptPrivate(parts, opened, aadV2(parsed.pubBytes, parsed.personPubSha256));
        } catch (AEADBadTagException e) {
            bestEffortDelete(pairFile);
            throw new PermanentInvalidationException(PairFailure.GCM_AUTH_FAILED, "master.pair decrypt failed");
        }
        if (!modulusMatches(pub, priv)) {
            try { priv.destroy(); } catch (Throwable ignored) {}
            bestEffortDelete(pairFile);
            throw new PermanentInvalidationException(PairFailure.MODULUS_MISMATCH, "master key pair modulus mismatch");
        }
        return priv;
    }

    /**
     * Opens legacy {@code master.priv} (+ optional {@code master.pub}). A missing or corrupt {@code master.pub}
     * never deletes {@code master.priv}; after decrypting an {@link RSAPrivateCrtKey}, it reconstructs the public
     * half and atomically upgrades to {@code master.pair} using the read-only {@code PERSON} certificate.
     */
    static PrivateKey openLegacy(File pairFile, File pubFile, File privFile, PairKeystore ks) throws Exception {
        if (!privFile.exists()) {
            throw new PermanentInvalidationException(PairFailure.PARSE_ERROR, "no master key");
        }
        final PrivParts parts;
        try {
            parts = parsePrivBlob(Files.readAllBytes(privFile.toPath()));
        } catch (IllegalArgumentException e) {
            bestEffortDelete(pubFile);
            bestEffortDelete(privFile);
            throw new PermanentInvalidationException(PairFailure.PARSE_ERROR, "legacy master key corrupted");
        }
        PublicKey pub = null;
        boolean pubMissingOrCorrupt = !pubFile.exists();
        if (!pubMissingOrCorrupt) {
            try {
                pub = decodePublic(Files.readAllBytes(pubFile.toPath()));
            } catch (IOException | GeneralSecurityException e) {
                pubMissingOrCorrupt = true;
            }
        }
        byte[] opened = ks.unwrapAesKey(parts.wrapped);
        final PrivateKey priv;
        try {
            priv = decryptPrivate(parts, opened, MASTER_AAD_V1);
        } catch (AEADBadTagException e) {
            bestEffortDelete(pubFile);
            bestEffortDelete(privFile);
            throw new PermanentInvalidationException(PairFailure.GCM_AUTH_FAILED, "legacy master key decrypt failed");
        }
        if (pub != null && !modulusMatches(pub, priv)) {
            try { priv.destroy(); } catch (Throwable ignored) {}
            bestEffortDelete(pubFile);
            bestEffortDelete(privFile);
            throw new PermanentInvalidationException(PairFailure.MODULUS_MISMATCH, "master key pair modulus mismatch");
        }
        if (pubMissingOrCorrupt && priv instanceof RSAPrivateCrtKey crt) {
            try {
                PublicKey recovered = KeyFactory.getInstance("RSA")
                        .generatePublic(new RSAPublicKeySpec(crt.getModulus(), crt.getPublicExponent()));
                PublicKey personPub = ks.readPersonCertPublicKey();
                sealAndCommitPair(pairFile, pubFile, privFile, personPub, new KeyPair(recovered, priv));
            } catch (Throwable ignored) {
                // Recovery is best-effort once decrypted; the valid private key is still returned and retried next open.
            }
        }
        return priv;
    }

    /** Writes to {@code .tmp}, fsyncs the file, renames atomically, and best-effort fsyncs the parent directory. */
    static void keepAtomic(File file, byte[] content) throws Exception {
        File dir = file.getParentFile();
        if (dir != null && !dir.isDirectory() && !dir.mkdirs()) {
            throw new IllegalStateException("no directory for it");
        }
        File tmp = new File(dir, file.getName() + ".tmp");
        try (FileOutputStream f = new FileOutputStream(tmp)) {
            f.write(content);
            f.getFD().sync();
        }
        if (!tmp.renameTo(file)) {
            throw new IllegalStateException("not written");
        }
        if (dir != null) {
            try (FileChannel ch = FileChannel.open(dir.toPath(), StandardOpenOption.READ)) {
                ch.force(true);
            } catch (IOException ignored) {
                // Rename already committed atomically; never report a committed write as failed.
            }
        }
    }
}
