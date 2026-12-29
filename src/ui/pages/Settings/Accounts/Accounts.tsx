import {
  Button,
  Divider,
  Empty,
  Flex,
  Input,
  Modal,
  Spin,
} from "antd";
import React, { useRef, useState } from "react";
import { useDispatch, useSelector } from "react-redux";
import {
  Authentication,
  AuthenticationRef
} from "../../../components";
import { useAccountSearch } from "../../../hooks/useAccountSearch";
import { Dispatch, RootState } from "../../../store";
import { cx, formatError } from "../../../utils/methods";
import styles from "./Accounts.module.scss";
import { AccountItem } from "../../../components/account-item/account_item";
import QuantumPurse from "../../../../core/quantum_purse";

const Accounts: React.FC = () => {
  const dispatch = useDispatch<Dispatch>();
  const wallet = useSelector((state: RootState) => state.wallet);
  const {
    createAccount: loadingCreateAccount,
    loadAccounts: loadingLoadAccounts,
    switchAccount: loadingSwitchAccount,
  } = useSelector((state: RootState) => state.loading.effects.wallet);

  const { searchTerm, debouncedSearchTerm, filteredAccounts, handleSearch } =
    useAccountSearch(wallet.accounts);

  const authenticationRef = useRef<AuthenticationRef>(null);
  const hintAuthRef = useRef<AuthenticationRef>(null);
  const [exportingHint, setExportingHint] = useState(false);

  const exportRestoreHint = async (password: Uint8Array) => {
    setExportingHint(true);
    try {
      const hint = await QuantumPurse.getInstance().exportRestoreHint(password);
      const url = URL.createObjectURL(new Blob([hint], { type: "application/json" }));
      const download = document.createElement("a");
      download.href = url;
      download.download = "quantum-purse-restore-hint.json";
      download.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) {
      Modal.error({ title: "Restore hint export failed", content: formatError(error), centered: true });
    } finally {
      password.fill(0);
      setExportingHint(false);
      hintAuthRef.current?.close();
    }
  };

  const createAccountHandler = async (password: Uint8Array) => {
    try {
      await dispatch.wallet.createAccount({ password });
    } catch (error) {
      Modal.error({
        title: 'Failed to Create Account',
        content: (
          <div>
            <p>{formatError(error)}</p>
          </div>
        ),
        centered: true,
        style: { transform: 'scale(0.9)' },
        transitionName: '',
        maskTransitionName: '',
      });
    } finally {
      password.fill(0);
      authenticationRef.current?.close();
    }
  };

  const renderAccountList = () => {
    if (filteredAccounts.length === 0 && debouncedSearchTerm) {
      return (
        <Empty
          description={
            <span style={{ color: 'var(--gray-01)' }}>
              No accounts found matching your search
            </span>
          }
          image={Empty.PRESENTED_IMAGE_SIMPLE}
        />
      );
    }

    return (
      <ul className="account-container">
        {filteredAccounts.map(({ address, name, spxLockArgs }, index) => (
          <React.Fragment key={spxLockArgs}>
            {index > 0 && (
              <Divider className="divider" key={`divider-${index}`} />
            )}
            <AccountItem
              key={spxLockArgs}
              address={address!}
              name={name}
              spxLockArgs={spxLockArgs}
              isLoading={loadingSwitchAccount}
            />
          </React.Fragment>
        ))}
      </ul>
    );
  };

  return (
    <section className={cx(styles.wallet, "panel")}>
      {/* <h1>Accounts</h1> */}

      <Flex
        justify="space-between"
        align="center"
        gap={8}
        style={{ marginBottom: 16, marginTop: 4 }}
      >
        <Input.Search
          placeholder="Search by name or address"
          onSearch={handleSearch}
          onChange={(e) => handleSearch(e.target.value)}
          allowClear
          style={{ width: "100%" }}
          value={searchTerm}
        />
        <Button
          type="primary"
          onClick={() => authenticationRef.current?.open()}
          loading={loadingCreateAccount}
          disabled={loadingCreateAccount || loadingLoadAccounts}
        >
          Gen New Account
        </Button>
      </Flex>
      <Button
        onClick={() => hintAuthRef.current?.open()}
        disabled={loadingCreateAccount || loadingLoadAccounts || wallet.accounts.length === 0}
        loading={exportingHint}
      >
        Export restore hint
      </Button>
      <div className={styles.accountListContainer}>
        <Spin size="large" spinning={loadingLoadAccounts}>
          {renderAccountList()}
        </Spin>
      </div>
      <Authentication
        title="Generate a new account"
        ref={authenticationRef}
        loading={loadingCreateAccount}
        authenCallback={createAccountHandler}
      />
      <Authentication
        title="Export restore hint"
        description="Save your account count and approximate scan starts. Keep the file private and back up your recovery phrase separately."
        ref={hintAuthRef}
        loading={exportingHint}
        authenCallback={exportRestoreHint}
      />
    </section>
  );
};

export default Accounts;
