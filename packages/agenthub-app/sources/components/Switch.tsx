import { createElement } from 'react';
import { Platform, StyleSheet, Switch as RNSwitch, type SwitchProps } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Deferred } from './Deferred';

type AgentHubSwitchProps = Omit<SwitchProps, 'accessibilityLabel'> & {
    accessibilityLabel: string;
};

const styles = StyleSheet.create({
    target: {
        minWidth: 44,
        minHeight: 44,
    },
});

export const Switch = (props: AgentHubSwitchProps) => {
    const { theme } = useUnistyles();
    const { value, disabled, style, ...rest } = props;
    const isOn = Boolean(value);

    const control = (
        <RNSwitch
            {...rest}
            style={Platform.OS === 'web' ? style : [styles.target, style]}
            value={value}
            disabled={disabled}
            trackColor={{ false: theme.colors.switch.track.inactive, true: theme.colors.switch.track.active }}
            ios_backgroundColor={theme.colors.switch.track.inactive}
            thumbColor={isOn ? theme.colors.switch.thumb.active : theme.colors.switch.thumb.inactive}
            {...{
                activeThumbColor: theme.colors.switch.thumb.active,
            }}
        />
    );

    return (
        <Deferred enabled={Platform.OS === 'android'}>
            {Platform.OS === 'web'
                ? createElement(
                      'label',
                      {
                          style: {
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              minWidth: 44,
                              minHeight: 44,
                              cursor: disabled ? 'default' : 'pointer',
                          },
                      },
                      control,
                  )
                : control}
        </Deferred>
    );
};
